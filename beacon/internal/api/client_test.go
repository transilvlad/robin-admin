package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestServerURL(t *testing.T) {
	for _, input := range []string{
		"http://example.com", "https://user:password@example.com", "https://example.com/?next=x",
		"https://example.com/a/../b", "https://example.com/a%2Fb", "https://example.com/a//b",
	} {
		if _, err := ParseServerURL(input); err == nil {
			t.Errorf("accepted unsafe URL %q", input)
		}
	}
	for _, input := range []string{"https://example.com/admin", "http://127.0.0.1:8080/admin", "http://[::1]:8080"} {
		if _, err := ParseServerURL(input); err != nil {
			t.Errorf("rejected %q: %v", input, err)
		}
	}
}

func TestHeartbeatPreservesBasePathAndNeverFollowsRedirects(t *testing.T) {
	var leaked bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leaked = r.Header.Get("Authorization") != ""
	}))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/api/beacon/heartbeat" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer rbn_test" {
			t.Error("device credential not supplied")
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["appVersion"] != "v1.2.3" {
			t.Errorf("current version was not sent: %v", err)
		}
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client, err := New(server.URL+"/admin", "rbn_test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.Heartbeat(context.Background(), 4, "v1.2.3"); err == nil {
		t.Fatal("redirect was accepted")
	}
	if leaked {
		t.Fatal("credential was sent to a redirect target")
	}
}

func TestHeartbeatValidatesResponse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"success": true,
			"data":    map[string]any{"deviceId": "id", "ip": "not-an-ip", "family": 4},
		})
	}))
	defer server.Close()
	client, err := New(server.URL, "rbn_test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.Heartbeat(context.Background(), 4, "v1.2.3"); err == nil {
		t.Fatal("invalid response was accepted")
	}
}

func TestAlertsSendsCursorUnderBasePath(t *testing.T) {
	var queries []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/api/beacon/alerts" || r.Method != http.MethodGet {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		queries = append(queries, r.URL.RawQuery)
		json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{
			"cursor": 12, "total": 1, "alerts": []map[string]any{{"id": 12, "title": "Robin Admin alert", "body": "Mail down"}},
		}})
	}))
	defer server.Close()
	client, err := New(server.URL+"/admin", "rbn_test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Alerts(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	after := int64(7)
	feed, err := client.Alerts(context.Background(), &after)
	if err != nil || feed.Cursor != 12 || len(feed.Alerts) != 1 || feed.Alerts[0].Body != "Mail down" {
		t.Fatalf("unexpected feed %+v: %v", feed, err)
	}
	if len(queries) != 2 || queries[0] != "" || queries[1] != "after=7" {
		t.Fatalf("unexpected cursors %q", queries)
	}
}
