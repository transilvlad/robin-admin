package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/transilvlad/robin-admin/beacon/branding"
	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/transilvlad/robin-admin/beacon/internal/auth"
	"github.com/transilvlad/robin-admin/beacon/internal/storage"
	"github.com/transilvlad/robin-admin/beacon/internal/tracker"
)

type State struct {
	SignedIn bool
	Server   string
	DeviceID string
	Fallback bool
	Sync     tracker.Snapshot
}

type App struct {
	ctx          context.Context
	cancel       context.CancelFunc
	store        *storage.Store
	version      string
	capabilities []string
	onChange     func(State)

	opMu    sync.Mutex
	mu      sync.RWMutex
	state   State
	client  *api.Client
	tracker *tracker.Tracker
}

// New creates the app; capabilities are what this build can do, such as "approvals".
func New(parent context.Context, store *storage.Store, version string, capabilities []string, onChange func(State)) *App {
	ctx, cancel := context.WithCancel(parent)
	return &App{ctx: ctx, cancel: cancel, store: store, version: version, capabilities: capabilities, onChange: onChange}
}

func (a *App) State() State {
	a.mu.RLock()
	defer a.mu.RUnlock()
	state := a.state
	state.Sync.Addresses = make(map[int]api.Heartbeat, len(a.state.Sync.Addresses))
	for family, address := range a.state.Sync.Addresses {
		state.Sync.Addresses[family] = address
	}
	return state
}

func (a *App) notify() {
	if a.onChange != nil {
		a.onChange(a.State())
	}
}

// Restore returns a warning flag if the Linux keyring is unavailable.
func (a *App) Restore() (bool, error) {
	a.opMu.Lock()
	defer a.opMu.Unlock()
	credentials, fallback, err := a.store.Load()
	if errors.Is(err, storage.ErrNotFound) {
		return fallback, nil
	}
	if err != nil {
		return fallback, err
	}
	client, err := api.New(credentials.ServerURL, credentials.Token)
	if err != nil {
		return fallback, err
	}
	a.start(client, credentials, fallback)
	return fallback, nil
}

func (a *App) start(client *api.Client, credentials storage.Credentials, fallback bool) {
	client.Capabilities = a.capabilities
	a.mu.Lock()
	a.client = client
	a.state = State{SignedIn: true, Server: credentials.ServerURL, DeviceID: credentials.DeviceID, Fallback: fallback}
	a.tracker = tracker.Start(a.ctx, client, credentials.DeviceID, a.version, func(snapshot tracker.Snapshot) {
		a.mu.Lock()
		if a.state.SignedIn && a.client == client {
			a.state.Sync = snapshot
		}
		a.mu.Unlock()
		a.notify()
	})
	a.mu.Unlock()
	a.notify()
}

func (a *App) SignIn(ctx context.Context, server string, open func(string) error) (bool, error) {
	a.opMu.Lock()
	defer a.opMu.Unlock()
	if a.State().SignedIn {
		return false, errors.New("already signed in")
	}
	client, err := api.New(server, "")
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(a.ctx, cancel)
	defer func() { stop(); cancel() }()
	hostname, err := os.Hostname()
	if err != nil {
		return false, fmt.Errorf("get device name: %w", err)
	}
	approval, err := auth.Begin(ctx, client, hostname, a.version, open)
	if err != nil {
		return false, err
	}
	issued, err := client.Exchange(ctx, approval.Code, approval.Verifier, approval.RedirectURI)
	if err != nil {
		return false, err
	}
	credentials := storage.Credentials{ServerURL: client.ServerURL(), DeviceID: issued.DeviceID, Token: issued.Token}
	authenticated, err := api.New(credentials.ServerURL, credentials.Token)
	if err != nil {
		return false, err
	}
	fallback, saveErr := a.store.Save(credentials)
	if saveErr != nil || ctx.Err() != nil {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 15*time.Second)
		revokeErr := authenticated.Revoke(cleanupCtx)
		cleanupCancel()
		if saveErr == nil {
			saveErr = ctx.Err()
		}
		if deleteErr := a.store.Delete(); deleteErr != nil {
			saveErr = errors.Join(saveErr, deleteErr)
		}
		if revokeErr != nil {
			return fallback, fmt.Errorf("could not finish sign-in: %v; also could not revoke the device (%v); revoke it in your profile", saveErr, revokeErr)
		}
		return fallback, fmt.Errorf("could not finish sign-in: %w", saveErr)
	}
	a.start(authenticated, credentials, fallback)
	return fallback, nil
}

func (a *App) UpdateNow(ctx context.Context) error {
	a.mu.RLock()
	active := a.tracker
	a.mu.RUnlock()
	if active == nil {
		return errors.New("sign in before updating")
	}
	return active.UpdateNow(ctx)
}

// Events waits for new events for the signed-in device.
func (a *App) Events(ctx context.Context, deviceID string, alerts bool, alertsAfter *int64, shown []string) (api.Events, error) {
	client, err := a.deviceClient(deviceID)
	if err != nil {
		return api.Events{}, err
	}
	return client.Events(ctx, alerts, alertsAfter, shown)
}

// AnswerApproval sends this device's answer to a sign-in approval.
func (a *App) AnswerApproval(ctx context.Context, deviceID, id string, answer api.ApprovalAnswer) (string, error) {
	client, err := a.deviceClient(deviceID)
	if err != nil {
		return "", err
	}
	return client.AnswerApproval(ctx, id, answer)
}

func (a *App) deviceClient(deviceID string) (*api.Client, error) {
	a.mu.RLock()
	client, current := a.client, a.state.DeviceID
	a.mu.RUnlock()
	if client == nil || current != deviceID {
		return nil, errors.New("sign in first")
	}
	return client, nil
}

func (a *App) SignOut(ctx context.Context) error {
	a.opMu.Lock()
	defer a.opMu.Unlock()
	a.mu.RLock()
	client, active := a.client, a.tracker
	a.mu.RUnlock()
	if client == nil || active == nil {
		return errors.New("not signed in")
	}
	active.Stop()
	err := client.Revoke(ctx)
	var apiErr *api.Error
	if err != nil && !(errors.As(err, &apiErr) && apiErr.Status == 401) {
		credentials, fallback, loadErr := a.store.Load()
		if loadErr == nil && a.ctx.Err() == nil {
			a.start(client, credentials, fallback)
		}
		if loadErr != nil {
			return errors.Join(fmt.Errorf("could not revoke device: %w", err), loadErr)
		}
		return fmt.Errorf("could not revoke device; %s remains signed in: %w", branding.Name, err)
	}
	deleteErr := a.store.Delete()
	a.mu.Lock()
	a.client, a.tracker = nil, nil
	a.state = State{}
	a.mu.Unlock()
	a.notify()
	if deleteErr != nil {
		return fmt.Errorf("device was revoked, but local credentials could not be fully removed: %w", deleteErr)
	}
	return nil
}

// Close stops the client without revoking the device or changing its lease.
func (a *App) Close() {
	a.cancel()
	a.opMu.Lock()
	defer a.opMu.Unlock()
	a.mu.RLock()
	active := a.tracker
	a.mu.RUnlock()
	if active != nil {
		active.Stop()
	}
}
