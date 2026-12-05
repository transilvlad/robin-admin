//go:build linux

package storage

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrivateLinuxFallback(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "beacon")
	store := New(dir, &fakeBackend{err: errors.New("no secret service")}, true)
	credential := Credentials{ServerURL: "https://admin.example.test", DeviceID: "32ad9cca-647d-45ca-8271-e628f898f7d1", Token: "rbn_" + strings.Repeat("x", 43)}
	if fallback, err := store.Save(credential); err != nil || !fallback {
		t.Fatalf("expected fallback: %v", err)
	}

	info, err := os.Stat(filepath.Join(dir, "credentials.json"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("credential permissions: %v %v", info, err)
	}
	loaded, fallback, err := store.Load()
	if err != nil || !fallback || loaded != credential {
		t.Fatalf("load fallback: %v", err)
	}
	if err := os.Chmod(filepath.Join(dir, "credentials.json"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Load(); err == nil {
		t.Fatal("accepted a non-private credential file")
	}
}

func TestFallbackOverridesOldKeyringAndSignOutDoesNotRestoreIt(t *testing.T) {
	backend := &fakeBackend{}
	store := New(filepath.Join(t.TempDir(), "beacon"), backend, true)
	old := Credentials{ServerURL: "https://admin.example.test", DeviceID: "32ad9cca-647d-45ca-8271-e628f898f7d1", Token: "rbn_" + strings.Repeat("x", 43)}
	current := old
	current.Token = "rbn_" + strings.Repeat("y", 43)
	if _, err := store.Save(old); err != nil {
		t.Fatal(err)
	}
	backend.err = errors.New("keyring unavailable")
	if fallback, err := store.Save(current); err != nil || !fallback {
		t.Fatalf("save fallback: %v", err)
	}
	backend.err = nil
	loaded, fallback, err := store.Load()
	if err != nil || !fallback || loaded != current {
		t.Fatalf("loaded old keyring entry instead of newer fallback: %v", err)
	}
	backend.err = errors.New("keyring unavailable")
	if err := store.Delete(); err == nil {
		t.Fatal("expected an explicit keyring deletion error")
	}
	if _, _, err := store.Load(); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatalf("unfinished credential removal was not reported: %v", err)
	}
	backend.err = nil
	if _, _, err := store.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old keyring credential was restored after sign-out: %v", err)
	}
	if backend.value != "" {
		t.Fatal("pending keyring credential was not deleted")
	}
}
