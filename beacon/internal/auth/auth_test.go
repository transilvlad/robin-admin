package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/transilvlad/robin-admin/beacon/internal/api"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func TestAuthorizationValidatesStateAndPKCE(t *testing.T) {
	client, err := api.New("https://admin.example.test/admin", "")
	if err != nil {
		t.Fatal(err)
	}
	var challenge string
	open := func(raw string) error {
		page, err := url.Parse(raw)
		if err != nil {
			return err
		}
		if page.Path != "/admin/beacon/authorize" {
			return fmt.Errorf("unexpected approval path %s", page.Path)
		}
		challenge = page.Query().Get("code_challenge")
		callback := page.Query().Get("redirect_uri")
		state := page.Query().Get("state")
		bad, err := http.Get(callback + "?state=wrong&code=" + strings.Repeat("x", 43))
		if err != nil {
			return err
		}
		bad.Body.Close()
		if bad.StatusCode != http.StatusBadRequest {
			return fmt.Errorf("accepted wrong state")
		}
		good, err := http.Get(callback + "?state=" + state + "&code=" + strings.Repeat("c", 43))
		if err != nil {
			return err
		}
		good.Body.Close()
		if good.StatusCode != http.StatusOK {
			return fmt.Errorf("valid callback failed")
		}
		return nil
	}
	result, err := Begin(context.Background(), client, "Laptop", "1.0.0", open)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(result.Verifier))
	if base64.RawURLEncoding.EncodeToString(hash[:]) != challenge {
		t.Fatal("PKCE challenge does not match verifier")
	}
	if result.Code != strings.Repeat("c", 43) {
		t.Fatal("wrong code returned")
	}
}

func TestResultPageStyleMatchesPolicy(t *testing.T) {
	for _, denied := range []bool{false, true} {
		w := httptest.NewRecorder()
		writeResultPage(w, denied)
		body := w.Body.String()
		start, end := strings.Index(body, "<style>"), strings.Index(body, "</style>")
		if start < 0 || end < start {
			t.Fatal("page has no stylesheet")
		}
		sum := sha256.Sum256([]byte(body[start+len("<style>") : end]))
		hash := "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
		if !strings.Contains(w.Header().Get("Content-Security-Policy"), "style-src "+hash+";") {
			t.Fatal("stylesheet hash is not allowed by the content security policy")
		}
		if !strings.Contains(body, `src="data:image/png;base64,`) {
			t.Fatal("page has no logo")
		}
		if want := map[bool]string{false: branding.Name + " is connected", true: "Sign-in declined"}[denied]; !strings.Contains(body, want) {
			t.Fatalf("page does not say %q", want)
		}
	}
}

func TestAuthorizationDenial(t *testing.T) {
	client, _ := api.New("https://admin.example.test", "")
	_, err := Begin(context.Background(), client, "Laptop", "1.0.0", func(raw string) error {
		page, _ := url.Parse(raw)
		callback := page.Query().Get("redirect_uri")
		resp, err := http.Get(callback + "?state=" + page.Query().Get("state") + "&error=access_denied")
		if err == nil {
			resp.Body.Close()
		}
		return err
	})
	if err != ErrDenied {
		t.Fatalf("got %v, want denied", err)
	}
}
