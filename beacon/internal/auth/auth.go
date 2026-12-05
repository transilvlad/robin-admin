package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
)

var ErrDenied = errors.New("device authorization was denied")
var codePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

type Authorization struct {
	Code        string
	Verifier    string
	RedirectURI string
}

type callbackResult struct {
	code string
	err  error
}

func randomValue() (string, error) {
	var data [32]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(data[:]), nil
}

func deviceName(name string) string {
	var result []rune
	for _, r := range strings.TrimSpace(name) {
		if !unicode.IsControl(r) && len(result) < 40 {
			result = append(result, r)
		}
	}
	if len(result) == 0 {
		return "Robin Beacon device"
	}
	return string(result)
}

// Begin opens a browser and accepts only a matching callback on a literal loopback address.
func Begin(ctx context.Context, client *api.Client, name, version string, open func(string) error) (Authorization, error) {
	verifier, err := randomValue()
	if err != nil {
		return Authorization{}, err
	}
	state, err := randomValue()
	if err != nil {
		return Authorization{}, err
	}
	challenge := sha256.Sum256([]byte(verifier))
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return Authorization{}, fmt.Errorf("start browser callback: %w", err)
	}
	defer listener.Close()
	host := listener.Addr().String()
	redirect := "http://" + host + "/callback"
	callback := make(chan callbackResult, 1)

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		values := r.URL.Query()
		if r.Method != http.MethodGet || r.Host != host || r.URL.Path != "/callback" ||
			len(values) != 2 || len(values["state"]) != 1 ||
			subtle.ConstantTimeCompare([]byte(values.Get("state")), []byte(state)) != 1 {
			http.Error(w, "Invalid authorization callback", http.StatusBadRequest)
			return
		}
		var result callbackResult
		switch {
		case len(values["code"]) == 1 && codePattern.MatchString(values.Get("code")):
			result.code = values.Get("code")
		case len(values["error"]) == 1 && values.Get("error") == "access_denied":
			result.err = ErrDenied
		default:
			http.Error(w, "Invalid authorization callback", http.StatusBadRequest)
			return
		}
		select {
		case callback <- result:
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte("You can close this browser tab and return to Robin Beacon."))
		default:
			http.Error(w, "Authorization already received", http.StatusConflict)
		}
	})
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 4096}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()

	params := url.Values{
		"name":           {deviceName(name)},
		"platform":       {runtime.GOOS},
		"arch":           {runtime.GOARCH},
		"app_version":    {version},
		"redirect_uri":   {redirect},
		"state":          {state},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])},
	}
	if err := open(client.WebURL("/beacon/authorize", params)); err != nil {
		return Authorization{}, fmt.Errorf("open browser: %w", err)
	}
	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	select {
	case result := <-callback:
		if result.err != nil {
			return Authorization{}, result.err
		}
		return Authorization{Code: result.code, Verifier: verifier, RedirectURI: redirect}, nil
	case err := <-done:
		return Authorization{}, fmt.Errorf("browser callback stopped: %w", err)
	case <-timer.C:
		return Authorization{}, errors.New("device authorization timed out")
	case <-ctx.Done():
		return Authorization{}, ctx.Err()
	}
}
