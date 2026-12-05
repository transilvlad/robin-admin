package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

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
