package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ncruces/zenity"
	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/storage"
)

type testSettingsError struct {
	opened  *bool
	openErr error
}

func (e *testSettingsError) Error() string { return "notifications are disabled" }

func (e *testSettingsError) OpenSettings() error {
	*e.opened = true
	return e.openErr
}

func TestNotificationSettingsPrompt(t *testing.T) {
	openErr := errors.New("settings unavailable")
	askErr := errors.New("dialog unavailable")
	tests := []struct {
		name         string
		notification func(*bool) error
		answer       error
		wantAsk      bool
		wantOpen     bool
		wantError    error
	}{
		{name: "open settings", notification: func(opened *bool) error { return &testSettingsError{opened: opened} }, wantAsk: true, wantOpen: true},
		{name: "not now", notification: func(opened *bool) error { return &testSettingsError{opened: opened} }, answer: zenity.ErrCanceled, wantAsk: true},
		{name: "opening fails", notification: func(opened *bool) error { return &testSettingsError{opened: opened, openErr: openErr} }, wantAsk: true, wantOpen: true, wantError: openErr},
		{name: "prompt fails", notification: func(opened *bool) error { return &testSettingsError{opened: opened} }, answer: askErr, wantAsk: true, wantError: askErr},
		{name: "other notification error", notification: func(*bool) error { return openErr }, wantError: openErr},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			opened, asked := false, false
			var shown error
			handleNotificationError(tc.notification(&opened), func(message string) error {
				asked = true
				if message != "notifications are disabled" {
					t.Errorf("unexpected prompt: %q", message)
				}
				return tc.answer
			}, func(err error) { shown = err })
			if asked != tc.wantAsk || opened != tc.wantOpen || !errors.Is(shown, tc.wantError) {
				t.Fatalf("asked=%v opened=%v error=%v; want asked=%v opened=%v error=%v",
					asked, opened, shown, tc.wantAsk, tc.wantOpen, tc.wantError)
			}
		})
	}
}

func TestMutingCancelsPendingNotification(t *testing.T) {
	started := make(chan struct{})
	ui := &trayUI{
		ctx: context.Background(),
		notifySend: func(ctx context.Context, _ string) error {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		},
	}
	ui.mu.Lock()
	ui.setNotificationStateLocked(true)
	sent := ui.sendNotificationLocked("address changed", false)
	ui.mu.Unlock()
	if !sent {
		t.Fatal("enabled notification was not scheduled")
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("notification did not start")
	}
	ui.mu.Lock()
	ui.setNotificationStateLocked(false)
	ui.mu.Unlock()
	done := make(chan struct{})
	go func() {
		ui.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("pending notification was not canceled")
	}
	if ui.notificationError != "" {
		t.Fatalf("muting recorded a delivery failure: %s", ui.notificationError)
	}
	ui.mu.Lock()
	sent = ui.sendNotificationLocked("address changed", false)
	ui.mu.Unlock()
	if sent {
		t.Fatal("muted notification was scheduled")
	}
}

func TestOldNotificationCannotReportAfterReenabling(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	ui := &trayUI{
		ctx: context.Background(),
		notifySend: func(context.Context, string) error {
			close(started)
			<-release
			return errors.New("old notification failed")
		},
	}
	ui.mu.Lock()
	ui.setNotificationStateLocked(true)
	ui.sendNotificationLocked("address changed", false)
	ui.mu.Unlock()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("notification did not start")
	}
	ui.mu.Lock()
	ui.setNotificationStateLocked(false)
	ui.setNotificationStateLocked(true)
	ui.mu.Unlock()
	close(release)
	ui.wg.Wait()
	if ui.notificationError != "" {
		t.Fatalf("previous delivery changed the new notification state: %s", ui.notificationError)
	}
}

func TestAlertsDeliverIndependentlyAndMuteCancelsThem(t *testing.T) {
	started := make(chan string, 1)
	ui := &trayUI{
		ctx: context.Background(),
		notifySend: func(ctx context.Context, message string) error {
			started <- message
			<-ctx.Done()
			return ctx.Err()
		},
	}
	ui.mu.Lock()
	ui.setAlertsStateLocked(true)
	ui.deliverLocked(ui.alertsContext, "Robin Admin alert: Mail relay down", false)
	ui.mu.Unlock()
	select {
	case message := <-started:
		if message != "Robin Admin alert: Mail relay down" {
			t.Fatalf("unexpected message %q", message)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("alert was not shown while desktop notifications were off")
	}
	ui.mu.Lock()
	ui.setAlertsStateLocked(false)
	ui.mu.Unlock()
	ui.wg.Wait()
	if ui.notificationError != "" {
		t.Fatalf("muting alerts recorded a delivery failure: %s", ui.notificationError)
	}
}

func TestFailedAlertNotificationDoesNotAdvanceCursor(t *testing.T) {
	store := storage.New(t.TempDir(), nil, false)
	sendErr := errors.New("notification service unavailable")
	ui := &trayUI{
		store: store,
		notifySend: func(context.Context, string) error {
			return sendErr
		},
	}
	feed := api.AlertFeed{
		Cursor: 42,
		Total:  1,
		Alerts: []api.Alert{{Title: "Robin Admin alert", Body: "Mail relay down"}},
	}
	if err := ui.deliverAlertFeed(context.Background(), "device-1", feed); !errors.Is(err, sendErr) {
		t.Fatalf("expected notification error, got %v", err)
	}
	if cursor, err := store.AlertCursor("device-1"); err != nil || cursor != nil {
		t.Fatalf("failed notification advanced cursor: %v %v", cursor, err)
	}
}

func TestSuccessfulAlertNotificationAdvancesCursorAfterDispatch(t *testing.T) {
	store := storage.New(t.TempDir(), nil, false)
	ui := &trayUI{
		store: store,
		notifySend: func(context.Context, string) error {
			cursor, err := store.AlertCursor("device-1")
			if err != nil {
				return err
			}
			if cursor != nil {
				return errors.New("cursor advanced before notification")
			}
			return nil
		},
	}
	feed := api.AlertFeed{
		Cursor: 42,
		Total:  1,
		Alerts: []api.Alert{{Title: "Robin Admin alert", Body: "Mail relay down"}},
	}
	if err := ui.deliverAlertFeed(context.Background(), "device-1", feed); err != nil {
		t.Fatal(err)
	}
	if cursor, err := store.AlertCursor("device-1"); err != nil || cursor == nil || *cursor != feed.Cursor {
		t.Fatalf("successful notification did not advance cursor: %v %v", cursor, err)
	}
}

func TestAlertsPreferenceResetsCursorBeforeEnablingAndKeepsItWhenDisabling(t *testing.T) {
	store := storage.New(filepath.Join(t.TempDir(), "config"), nil, false)
	cursorPath := filepath.Join(store.Directory(), "alerts-cursor")
	if err := os.MkdirAll(cursorPath, 0700); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Join(cursorPath, "blocker")
	if err := os.WriteFile(blocker, []byte("block"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := persistAlertsPreference(store, true); err == nil {
		t.Fatal("enabled alerts despite failing to clear the old cursor")
	}
	if enabled, err := store.AlertsEnabled(); err != nil || enabled {
		t.Fatalf("failed enable changed the stored preference: %v %v", enabled, err)
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(cursorPath); err != nil {
		t.Fatal(err)
	}
	if err := store.SetAlertCursor("device-1", 42); err != nil {
		t.Fatal(err)
	}
	if err := store.SetAlertsEnabled(true); err != nil {
		t.Fatal(err)
	}
	if err := persistAlertsPreference(store, false); err != nil {
		t.Fatal(err)
	}
	if enabled, err := store.AlertsEnabled(); err != nil || enabled {
		t.Fatalf("disable did not persist: %v %v", enabled, err)
	}
	if cursor, err := store.AlertCursor("device-1"); err != nil || cursor == nil || *cursor != 42 {
		t.Fatalf("disable unexpectedly changed the cursor: %v %v", cursor, err)
	}
	if err := persistAlertsPreference(store, true); err != nil {
		t.Fatal(err)
	}
	if cursor, err := store.AlertCursor("device-1"); err != nil || cursor != nil {
		t.Fatalf("enable did not reset the cursor: %v %v", cursor, err)
	}
}
