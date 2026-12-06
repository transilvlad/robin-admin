package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"fyne.io/systray"
	"github.com/ncruces/zenity"
	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/app"
	"github.com/transilvlad/robin-admin/beacon/internal/auth"
	"github.com/transilvlad/robin-admin/beacon/internal/autostart"
	"github.com/transilvlad/robin-admin/beacon/internal/browser"
	"github.com/transilvlad/robin-admin/beacon/internal/icon"
	"github.com/transilvlad/robin-admin/beacon/internal/notifications"
	"github.com/transilvlad/robin-admin/beacon/internal/storage"
	selfupdate "github.com/transilvlad/robin-admin/beacon/internal/update"
	"golang.org/x/mod/semver"
)

type trayUI struct {
	client            *app.App
	store             *storage.Store
	busy              atomic.Bool
	mu                sync.Mutex
	wg                sync.WaitGroup
	ctx               context.Context
	cancel            context.CancelFunc
	onReady           func()
	closing           bool
	applying          bool
	updating          bool
	latest            app.State
	notifications     notifications.Tracker
	notifyEnabled     bool
	notifyContext     context.Context
	notifyCancel      context.CancelFunc
	notifySend        func(context.Context, string) error
	notificationError string
	staged            *selfupdate.Staged
	stageURL          string
	lastUpdateVersion string
	lastUpdateURL     string
	lastUpdateCheck   time.Time
	updateError       string
	title             *systray.MenuItem
	status            *systray.MenuItem
	user              *systray.MenuItem
	signIn            *systray.MenuItem
	check             *systray.MenuItem
	update            *systray.MenuItem
	open              *systray.MenuItem
	start             *systray.MenuItem
	notificationMenu  *systray.MenuItem
	restart           *systray.MenuItem
	about             *systray.MenuItem
	signOut           *systray.MenuItem
	quit              *systray.MenuItem
}

func runTray(ctx context.Context, store *storage.Store, onReady func()) {
	updateCtx, cancel := context.WithCancel(ctx)
	ui := &trayUI{ctx: updateCtx, cancel: cancel, onReady: onReady, store: store, notifySend: notifications.Send}
	ui.client = app.New(ctx, store, version, ui.refresh)
	systray.Run(func() { ui.ready(ctx) }, ui.close)
}

func (ui *trayUI) ready(ctx context.Context) {
	systray.SetTitle("Robin Beacon")
	systray.SetTooltip("Robin Beacon")
	ui.title = systray.AddMenuItem("Robin Beacon", "")
	ui.title.Disable()
	ui.status = systray.AddMenuItem("Signed out", "")
	ui.status.Disable()
	ui.user = systray.AddMenuItem("", "")
	ui.user.Disable()
	systray.AddSeparator()
	ui.signIn = systray.AddMenuItem("Sign in...", "Sign in through your browser")
	ui.signIn.Disable()
	ui.check = systray.AddMenuItem("Check status...", "Show device status")
	ui.update = systray.AddMenuItem("Update now", "Refresh known addresses now")
	ui.open = systray.AddMenuItem("Open Robin Admin", "Manage your devices")
	systray.AddSeparator()
	ui.start = systray.AddMenuItemCheckbox("Start at login", "Launch Beacon when you sign in", false)
	enabled, err := ui.store.NotificationsEnabled()
	if err != nil {
		go showError(fmt.Errorf("could not read notification preference: %w", err))
	}
	ui.mu.Lock()
	ui.setNotificationStateLocked(enabled)
	ui.mu.Unlock()
	ui.notificationMenu = systray.AddMenuItemCheckbox("Desktop notifications", "Show address and sync notifications", enabled)
	ui.restart = systray.AddMenuItem("Restart to update", "Install the verified update")
	ui.restart.Hide()
	ui.about = systray.AddMenuItem("About", "About Robin Beacon")
	systray.AddSeparator()
	ui.signOut = systray.AddMenuItem("Sign out", "Revoke the device and expire its addresses")
	ui.quit = systray.AddMenuItem("Quit", "Exit without revoking the device")
	enabled, err = autostart.Enabled()
	if err != nil {
		go showError(fmt.Errorf("could not read start-at-login setting: %w", err))
	} else if enabled {
		ui.start.Check()
	}
	ui.refresh(ui.client.State())
	go func() {
		fallback, err := ui.client.Restore()
		ui.signIn.Enable()
		if err != nil {
			showError(fmt.Errorf("could not restore the Beacon session: %w", err))
		} else {
			if ui.onReady != nil {
				ui.onReady()
			}
			if fallback && ui.client.State().SignedIn {
				showInfo("The system keyring is unavailable. This device uses a private local credential file.")
			}
		}
	}()
	go func() {
		for {
			select {
			case <-ctx.Done():
				systray.Quit()
				return
			case <-ui.signIn.ClickedCh:
				go ui.signInAction(ctx)
			case <-ui.check.ClickedCh:
				go ui.statusAction()
			case <-ui.update.ClickedCh:
				go ui.updateAction(ctx)
			case <-ui.open.ClickedCh:
				go ui.openAction()
			case <-ui.start.ClickedCh:
				go ui.autostartAction()
			case <-ui.notificationMenu.ClickedCh:
				go ui.notificationAction()
			case <-ui.restart.ClickedCh:
				go ui.restartAction()
			case <-ui.about.ClickedCh:
				go showInfo("Robin Beacon " + version + "\n\nConnect Beacon to your Robin Admin account with browser sign-in and device approval. Keep network addresses current, check status, refresh on demand, and receive optional desktop notifications.")
			case <-ui.signOut.ClickedCh:
				go ui.signOutAction(ctx)
			case <-ui.quit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()
}

func (ui *trayUI) refresh(state app.State) {
	ui.mu.Lock()
	if ui.status == nil || ui.closing {
		ui.mu.Unlock()
		return
	}
	current := ui.client.State()
	if state.SignedIn != current.SignedIn ||
		(state.SignedIn && (state.DeviceID != current.DeviceID || state.Server != current.Server)) {
		ui.mu.Unlock()
		return
	}
	notice := ui.notifications.Observe(state)
	ui.latest = state
	iconState := "signed-out"
	if state.SignedIn {
		iconState = "syncing"
		ui.signIn.Hide()
		ui.check.Show()
		ui.update.Show()
		ui.open.Show()
		ui.signOut.Show()
		ui.user.Show()
		account := state.Sync.Account
		if account == "" {
			account = "Connecting..."
		}
		ui.user.SetTitle("Signed in as " + account)
		switch {
		case state.Sync.LastError != "":
			iconState = "warning"
			ui.status.SetTitle("Update failed; retry scheduled")
		case state.Sync.LastSuccess.IsZero():
			ui.status.SetTitle("Connecting...")
		default:
			iconState = "normal"
			ip := ""
			if address, ok := state.Sync.Addresses[4]; ok {
				ip = " · " + address.IP
			} else if address, ok := state.Sync.Addresses[6]; ok {
				ip = " · " + address.IP
			}
			ui.status.SetTitle("Up to date" + ip + " · " + state.Sync.LastSuccess.Format("15:04"))
		}
	} else {
		ui.signIn.Show()
		ui.check.Hide()
		ui.update.Hide()
		ui.open.Hide()
		ui.signOut.Hide()
		ui.user.Hide()
		ui.status.SetTitle("Signed out")
	}
	ui.scheduleUpdateLocked(state)
	regular, template, err := icon.Images(iconState)
	if err != nil {
		log.Printf("load tray icon: %v", err)
	} else {
		systray.SetTemplateIcon(template, regular)
	}
	if notice != "" {
		ui.sendNotificationLocked(notice, false)
	}
	ui.mu.Unlock()
}

func (ui *trayUI) scheduleUpdateLocked(state app.State) {
	if ui.closing || ui.applying {
		return
	}
	target := ""
	if state.SignedIn && state.Sync.AutoUpdate && state.Sync.ServerVersion != nil {
		target = *state.Sync.ServerVersion
	}
	if ui.staged != nil && (ui.staged.Version != target || ui.stageURL != state.Sync.UpdateURL) {
		if err := os.Remove(ui.staged.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
			ui.updateError = fmt.Sprintf("could not remove an outdated staged update: %v", err)
			log.Print(ui.updateError)
		}
		ui.staged = nil
		ui.restart.Hide()
	}
	if target == "" || !semver.IsValid(version) || !semver.IsValid(target) || semver.Compare(target, version) <= 0 {
		ui.updateError = ""
		return
	}
	if _, err := selfupdate.ParsePublicKey(updatePublicKey); err != nil {
		ui.updateError = err.Error()
		return
	}
	if ui.staged != nil || ui.updating ||
		(ui.lastUpdateVersion == target && ui.lastUpdateURL == state.Sync.UpdateURL && time.Since(ui.lastUpdateCheck) < 5*time.Minute) {
		return
	}
	ui.updating = true
	ui.lastUpdateVersion, ui.lastUpdateURL, ui.lastUpdateCheck = target, state.Sync.UpdateURL, time.Now()
	baseURL := state.Sync.UpdateURL
	ui.wg.Add(1)
	go func() {
		defer ui.wg.Done()
		staged, err := selfupdate.CheckAndStage(ui.ctx, version, target, baseURL, updatePublicKey)
		ui.mu.Lock()
		defer ui.mu.Unlock()
		ui.updating = false
		if err != nil {
			if !ui.closing && !errors.Is(err, context.Canceled) {
				ui.updateError = err.Error()
			}
			return
		}
		if staged == nil {
			return
		}
		latest := ui.latest
		if ui.closing || !latest.SignedIn || !latest.Sync.AutoUpdate || latest.Sync.ServerVersion == nil ||
			*latest.Sync.ServerVersion != target || latest.Sync.UpdateURL != baseURL {
			if err := os.Remove(staged.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
				ui.updateError = fmt.Sprintf("could not remove an outdated staged update: %v", err)
				log.Print(ui.updateError)
			}
			return
		}
		ui.staged, ui.stageURL, ui.updateError = staged, baseURL, ""
		ui.restart.SetTitle("Restart to update to " + target)
		ui.restart.Show()
	}()
}

func (ui *trayUI) close() {
	ui.mu.Lock()
	ui.closing = true
	ui.cancel()
	ui.mu.Unlock()
	ui.client.Close()
	ui.wg.Wait()
	ui.mu.Lock()
	defer ui.mu.Unlock()
	if ui.staged != nil && !ui.applying {
		if err := os.Remove(ui.staged.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
			log.Printf("remove staged Beacon update: %v", err)
		}
	}
}

func (ui *trayUI) restartAction() {
	if !ui.busy.CompareAndSwap(false, true) {
		return
	}
	defer ui.busy.Store(false)
	ui.mu.Lock()
	if ui.staged == nil || ui.closing {
		ui.mu.Unlock()
		return
	}
	if err := selfupdate.Begin(ui.staged); err != nil {
		ui.mu.Unlock()
		showError(fmt.Errorf("could not install the update: %w", err))
		return
	}
	ui.applying = true
	ui.mu.Unlock()
	systray.Quit()
}

func (ui *trayUI) statusAction() {
	message := statusText(ui.client.State())
	ui.mu.Lock()
	updateError := ui.updateError
	notificationError := ui.notificationError
	ui.mu.Unlock()
	if updateError != "" {
		message += "\nUpdate: " + updateError
	}
	if notificationError != "" {
		message += "\nNotifications: " + notificationError
	}
	showInfo(message)
}

func (ui *trayUI) signInAction(ctx context.Context) {
	if !ui.busy.CompareAndSwap(false, true) {
		return
	}
	defer ui.busy.Store(false)
	server, err := zenity.Entry("Enter your Robin Admin URL:", zenity.Title("Sign in to Robin Beacon"), zenity.EntryText("https://"))
	if errors.Is(err, zenity.ErrCanceled) {
		return
	}
	if err != nil {
		showError(err)
		return
	}
	fallback, err := ui.client.SignIn(ctx, server, browser.Open)
	if errors.Is(err, auth.ErrDenied) || errors.Is(err, context.Canceled) {
		return
	}
	if err != nil {
		showError(err)
		return
	}
	if fallback {
		showInfo("The system keyring is unavailable. The device credential was stored in a private local file.")
	}
}

func (ui *trayUI) updateAction(ctx context.Context) {
	if !ui.busy.CompareAndSwap(false, true) {
		return
	}
	defer ui.busy.Store(false)
	timeout, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	ui.mu.Lock()
	ui.notifications.BeginManualUpdate()
	ui.mu.Unlock()
	err := ui.client.UpdateNow(timeout)
	ui.mu.Lock()
	notice := ui.notifications.EndManualUpdate(err == nil)
	sent := false
	if err == nil {
		sent = ui.sendNotificationLocked(notice, true)
	}
	ui.mu.Unlock()
	if err != nil {
		showError(fmt.Errorf("could not refresh the address: %w", err))
		return
	}
	if !sent && ctx.Err() == nil {
		showInfo(notice)
	}
}

func (ui *trayUI) openAction() {
	state := ui.client.State()
	client, err := api.New(state.Server, "")
	if err == nil {
		err = browser.Open(client.WebURL("/profile", nil))
	}
	if err != nil {
		showError(err)
	}
}

func (ui *trayUI) autostartAction() {
	enabled, err := autostart.Enabled()
	if err == nil {
		err = autostart.Set(!enabled)
	}
	if err != nil {
		showError(fmt.Errorf("could not change start-at-login: %w", err))
		return
	}
	if enabled {
		ui.start.Uncheck()
	} else {
		ui.start.Check()
	}
}

func (ui *trayUI) notificationAction() {
	ui.mu.Lock()
	if ui.closing {
		ui.mu.Unlock()
		return
	}
	enabled := !ui.notifyEnabled
	err := ui.store.SetNotificationsEnabled(enabled)
	if err == nil {
		ui.setNotificationStateLocked(enabled)
		ui.notificationError = ""
		if enabled {
			ui.notificationMenu.Check()
			ui.sendNotificationLocked("Desktop notifications are enabled.", true)
		} else {
			ui.notificationMenu.Uncheck()
		}
	}
	ui.mu.Unlock()
	if err != nil {
		showError(fmt.Errorf("could not change notification preference: %w", err))
		return
	}
}

func (ui *trayUI) setNotificationStateLocked(enabled bool) {
	if ui.notifyCancel != nil {
		ui.notifyCancel()
		ui.notifyCancel = nil
		ui.notifyContext = nil
	}
	ui.notifyEnabled = enabled
	if enabled {
		ui.notifyContext, ui.notifyCancel = context.WithCancel(ui.ctx)
	}
}

func (ui *trayUI) sendNotificationLocked(message string, reportFailure bool) bool {
	if !ui.notifyEnabled || ui.closing {
		return false
	}
	parent := ui.notifyContext
	ui.wg.Add(1)
	go func() {
		defer ui.wg.Done()
		ctx, cancel := context.WithTimeout(parent, 10*time.Second)
		defer cancel()
		err := ui.notifySend(ctx, message)
		if parent.Err() != nil {
			return
		}
		ui.mu.Lock()
		if ui.notifyContext != parent || ui.closing {
			ui.mu.Unlock()
			return
		}
		if err != nil {
			ui.notificationError = err.Error()
		} else {
			ui.notificationError = ""
		}
		ui.mu.Unlock()
		if err != nil {
			log.Printf("Beacon notification: %v", err)
			if reportFailure {
				go showNotificationError(err)
			}
		}
	}()
	return true
}

type notificationSettingsError interface {
	error
	OpenSettings() error
}

func showNotificationError(err error) {
	handleNotificationError(err, func(message string) error {
		return zenity.Question(message+"\n\nOpen Windows notification settings?",
			zenity.Title("Robin Beacon"), zenity.OKLabel("Open settings"), zenity.CancelLabel("Not now"))
	}, showError)
}

func handleNotificationError(err error, ask func(string) error, show func(error)) {
	var settings notificationSettingsError
	if !errors.As(err, &settings) {
		show(fmt.Errorf("could not display a desktop notification: %w", err))
		return
	}
	if err := ask(settings.Error()); err != nil {
		if !errors.Is(err, zenity.ErrCanceled) {
			show(fmt.Errorf("could not show notification settings prompt: %w", err))
		}
		return
	}
	if err := settings.OpenSettings(); err != nil {
		show(fmt.Errorf("could not open notification settings: %w", err))
	}
}

func (ui *trayUI) signOutAction(ctx context.Context) {
	if !ui.busy.CompareAndSwap(false, true) {
		return
	}
	defer ui.busy.Store(false)
	if err := zenity.Question("Sign out and expire this device's known addresses immediately?",
		zenity.Title("Sign out of Robin Beacon"), zenity.OKLabel("Sign out")); err != nil {
		if !errors.Is(err, zenity.ErrCanceled) {
			showError(err)
		}
		return
	}
	timeout, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	if err := ui.client.SignOut(timeout); err != nil {
		showError(err)
	}
}

func statusText(state app.State) string {
	if !state.SignedIn {
		return "Not signed in."
	}
	lines := []string{"Server: " + state.Server, "Account: " + state.Sync.Account, "Device: " + state.DeviceID, "Version: " + version}
	for _, family := range []int{4, 6} {
		if address, ok := state.Sync.Addresses[family]; ok {
			lines = append(lines, fmt.Sprintf("IPv%d: %s (%s; expires %s)", family, address.IP, address.Network, address.ExpiresAt.Local().Format(time.RFC1123)))
		}
	}
	if !state.Sync.LastSuccess.IsZero() {
		lines = append(lines, "Last update: "+state.Sync.LastSuccess.Local().Format(time.RFC1123))
	}
	if state.Sync.LastError != "" {
		lines = append(lines, "Last error: "+state.Sync.LastError)
	}
	if state.Fallback {
		lines = append(lines, "Credential storage: private local file (system keyring unavailable)")
	}
	return strings.Join(lines, "\n")
}

func showInfo(message string) {
	if err := zenity.Info(message, zenity.Title("Robin Beacon")); err != nil {
		log.Printf("show Beacon dialog: %v; %s", err, message)
	}
}

func showError(err error) {
	if dialogErr := zenity.Error(err.Error(), zenity.Title("Robin Beacon")); dialogErr != nil {
		log.Printf("Beacon error: %v (dialog: %v)", err, dialogErr)
	}
}
