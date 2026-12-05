package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNotificationPreferencePersistsForUser(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "config")
	store := New(dir, &fakeBackend{}, false)
	if enabled, err := store.NotificationsEnabled(); err != nil || enabled {
		t.Fatalf("notifications should default to off: enabled=%v err=%v", enabled, err)
	}
	if err := store.SetNotificationsEnabled(true); err != nil {
		t.Fatal(err)
	}
	restarted := New(dir, &fakeBackend{}, false)
	if enabled, err := restarted.NotificationsEnabled(); err != nil || !enabled {
		t.Fatalf("notification opt-in was not persisted: enabled=%v err=%v", enabled, err)
	}
	if err := restarted.Delete(); err != nil {
		t.Fatal(err)
	}
	if enabled, err := restarted.NotificationsEnabled(); err != nil || !enabled {
		t.Fatalf("sign-out changed the user's preference: enabled=%v err=%v", enabled, err)
	}
	if err := restarted.SetNotificationsEnabled(false); err != nil {
		t.Fatal(err)
	}
	if enabled, err := store.NotificationsEnabled(); err != nil || enabled {
		t.Fatalf("notification opt-out was not persisted: enabled=%v err=%v", enabled, err)
	}
}

func TestNotificationPreferenceRejectsInvalidFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, notificationsEnabledFile), 0700); err != nil {
		t.Fatal(err)
	}
	store := New(dir, &fakeBackend{}, false)
	if _, err := store.NotificationsEnabled(); err == nil {
		t.Fatal("expected an error for a non-regular preference")
	}
	if err := store.SetNotificationsEnabled(false); err == nil {
		t.Fatal("expected an error instead of removing an invalid preference")
	}
}
