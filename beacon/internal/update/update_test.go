package update

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSignedUpdateAndDowngradeProtection(t *testing.T) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	asset, err := assetName()
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("verified update payload")
	hash := sha256.Sum256(payload)
	manifest := []byte(fmt.Sprintf("# robin-beacon-version: v1.1.0\n%x  %s\n", hash, asset))
	signature := base64.StdEncoding.EncodeToString(ed25519.Sign(private, manifest))
	bad := false
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "SHA256SUMS.beacon":
			_, _ = w.Write(manifest)
		case "SHA256SUMS.beacon.sig":
			_, _ = w.Write([]byte(signature))
		default:
			if bad {
				_, _ = w.Write([]byte("tampered"))
			} else {
				_, _ = w.Write(payload)
			}
		}
	}))
	defer server.Close()
	target := filepath.Join(t.TempDir(), "beacon")
	if err := os.WriteFile(target, []byte("current"), 0700); err != nil {
		t.Fatal(err)
	}
	key := base64.StdEncoding.EncodeToString(public)
	staged, err := checkAndStage(context.Background(), "v1.0.0", "v1.1.0", server.URL, key, target, server.Client())
	if err != nil || staged == nil {
		t.Fatalf("stage signed update: %v", err)
	}
	defer os.Remove(staged.Path)
	if data, err := os.ReadFile(staged.Path); err != nil || string(data) != string(payload) {
		t.Fatalf("wrong staged payload: %v", err)
	}
	if downgraded, err := checkAndStage(context.Background(), "v1.1.0", "v1.0.0", server.URL, key, target, server.Client()); err != nil || downgraded != nil {
		t.Fatalf("downgrade was accepted: %v", err)
	}
	if _, err := checkAndStage(context.Background(), "v1.0.0", "v1.2.0", server.URL, key, target, server.Client()); err == nil {
		t.Fatal("signed manifest for a different version was accepted")
	}
	if err := os.WriteFile(staged.Path, []byte("tampered"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := Begin(staged); err == nil {
		t.Fatal("staged binary modified after verification was accepted")
	}
	bad = true
	if _, err := checkAndStage(context.Background(), "v1.0.0", "v1.1.0", server.URL, key, target, server.Client()); err == nil {
		t.Fatal("tampered payload was accepted")
	}
	signature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
	if _, err := checkAndStage(context.Background(), "v1.0.0", "v1.1.0", server.URL, key, target, server.Client()); err == nil {
		t.Fatal("invalid signature was accepted")
	}
}

func TestReplacementCanRollBack(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "beacon")
	stage := filepath.Join(dir, ".robin-beacon-update-test")
	backup := stage + ".backup"
	if err := os.WriteFile(target, []byte("old"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stage, []byte("new"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := replace(target, stage, backup); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(target); string(data) != "new" {
		t.Fatal("new executable was not installed")
	}
	if err := restore(target, backup); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(target); string(data) != "old" {
		t.Fatal("previous executable was not restored")
	}
}

func TestApplyStartsUpdateAndRestoresFailedStartup(t *testing.T) {
	dir := t.TempDir()
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	stage := filepath.Join(dir, ".robin-beacon-update-fixture"+suffix)
	target := filepath.Join(dir, "beacon"+suffix)
	for _, build := range []struct{ output, version string }{{stage, "new"}, {target, "old"}} {
		cmd := exec.Command("go", "build", "-ldflags", "-X main.fixtureVersion="+build.version, "-o", build.output, "./testdata")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build %s fixture: %v: %s", build.version, err, output)
		}
	}
	old, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	newBinary, err := os.ReadFile(stage)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(old, newBinary) {
		t.Fatal("update and previous executable unexpectedly match")
	}
	run := func(fail bool) error {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		nonce := strings.Repeat("a", 32)
		marker := stage + ".ready"
		cmd := exec.CommandContext(ctx, stage, "--beacon-apply", "--beacon-target", target,
			"--beacon-marker", marker, "--beacon-nonce", nonce)
		cmd.Env = append(os.Environ(),
			"BEACON_TEST_LOCK="+filepath.Join(dir, "lock"),
			"BEACON_TEST_STOP="+filepath.Join(dir, "stop"),
			"BEACON_TEST_DONE="+filepath.Join(dir, "done"),
			"BEACON_TEST_RESTARTED="+filepath.Join(dir, "restarted"))
		if fail {
			cmd.Env = append(cmd.Env, "BEACON_TEST_FAIL=1")
		}
		output, err := cmd.CombinedOutput()
		if ctx.Err() != nil {
			t.Fatalf("update helper timed out: %s", output)
		}
		if err != nil {
			return fmt.Errorf("%w: %s", err, output)
		}
		return nil
	}
	if err := run(true); err == nil {
		t.Fatal("failed startup did not report rollback")
	}
	waitForFile(t, filepath.Join(dir, "restarted"))
	restored, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(restored, old) {
		t.Fatalf("failed startup did not restore the previous executable: %v", err)
	}
	if err := run(false); err != nil {
		t.Fatalf("apply verified update: %v", err)
	}
	installed, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(installed, newBinary) {
		t.Fatalf("new executable was not installed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "stop"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	waitForFile(t, filepath.Join(dir, "done"))
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", filepath.Base(path))
}
