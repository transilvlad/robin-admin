package storage

import (
	"errors"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"
)

type fakeBackend struct {
	value string
	err   error
}

func (b *fakeBackend) Get(_, _ string) (string, error) {
	if b.err != nil {
		return "", b.err
	}
	if b.value == "" {
		return "", keyring.ErrNotFound
	}
	return b.value, nil
}
func (b *fakeBackend) Set(_, _, value string) error {
	if b.err != nil {
		return b.err
	}
	b.value = value
	return nil
}
func (b *fakeBackend) Delete(_, _ string) error {
	if b.err != nil {
		return b.err
	}
	b.value = ""
	return nil
}

func TestKeyringRoundTrip(t *testing.T) {
	backend := &fakeBackend{}
	store := New(t.TempDir(), backend, false)
	credential := Credentials{ServerURL: "https://admin.example.test", DeviceID: "32ad9cca-647d-45ca-8271-e628f898f7d1", Token: "rbn_" + strings.Repeat("x", 43)}
	if fallback, err := store.Save(credential); err != nil || fallback {
		t.Fatalf("save: fallback=%v error=%v", fallback, err)
	}
	loaded, fallback, err := store.Load()
	if err != nil || fallback || loaded != credential {
		t.Fatalf("load: fallback=%v error=%v", fallback, err)
	}
	if err := store.Delete(); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Load(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected no credentials, got %v", err)
	}
}

func TestUnavailableKeyringDoesNotSilentlyStoreCredentials(t *testing.T) {
	store := New(t.TempDir(), &fakeBackend{err: errors.New("keyring unavailable")}, false)
	credential := Credentials{ServerURL: "https://admin.example.test", DeviceID: "32ad9cca-647d-45ca-8271-e628f898f7d1", Token: "rbn_" + strings.Repeat("x", 43)}
	if _, err := store.Save(credential); err == nil {
		t.Fatal("expected keyring failure")
	}
}
