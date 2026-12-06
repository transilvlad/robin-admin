package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/ncruces/zenity"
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
