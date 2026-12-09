package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/storage"
	"github.com/zalando/go-keyring"
)

type memoryKeyring struct{ value string }

func (m *memoryKeyring) Get(_, _ string) (string, error) {
	if m.value == "" {
		return "", keyring.ErrNotFound
	}
	return m.value, nil
}
func (m *memoryKeyring) Set(_, _, value string) error { m.value = value; return nil }
func (m *memoryKeyring) Delete(_, _ string) error     { m.value = ""; return nil }

func TestQuitKeepsLeaseAndSignOutRevokes(t *testing.T) {
	var revoked atomic.Int32
	device := "32ad9cca-647d-45ca-8271-e628f898f7d1"
	token := "rbn_" + strings.Repeat("x", 43)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/beacon/token":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"deviceId": device, "token": token}})
		case "/admin/api/beacon/heartbeat":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{
				"deviceId": device, "ip": "203.0.113.1", "network": "203.0.113.1/32",
				"family": 4, "expiresAt": time.Now().Add(time.Hour), "heartbeatSeconds": 300,
			}})
		case "/admin/api/beacon/session":
			revoked.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": nil})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	keyring := &memoryKeyring{}
	store := storage.New(t.TempDir(), keyring, false)
	first := New(context.Background(), store, "1.0.0", nil, nil)
	open := func(raw string) error {
		page, _ := url.Parse(raw)
		resp, err := http.Get(page.Query().Get("redirect_uri") + "?state=" + page.Query().Get("state") + "&code=" + strings.Repeat("c", 43))
		if err == nil {
			resp.Body.Close()
		}
		return err
	}
	if _, err := first.SignIn(context.Background(), server.URL+"/admin", open); err != nil {
		t.Fatal(err)
	}
	if first.State().DeviceID != device {
		t.Fatal("signed-in status did not include the device ID")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := first.UpdateNow(ctx); err != nil {
		t.Fatal(err)
	}
	first.Close()
	if revoked.Load() != 0 || keyring.value == "" {
		t.Fatal("quit revoked or removed the device")
	}
	second := New(context.Background(), store, "1.0.0", nil, nil)
	if _, err := second.Restore(); err != nil {
		t.Fatal(err)
	}
	if err := second.SignOut(ctx); err != nil {
		t.Fatal(err)
	}
	second.Close()
	if revoked.Load() != 1 || keyring.value != "" {
		t.Fatal("sign-out did not revoke and remove the device")
	}
}
