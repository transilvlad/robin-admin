//go:build darwin

package update

import (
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
	"strings"
	"testing"
	"time"
)

func fixtureApp(t *testing.T, bundle, version string) string {
	t.Helper()
	executable := filepath.Join(bundle, "Contents", "MacOS", "RobinBeacon")
	command := func(name string, args ...string) {
		t.Helper()
		if _, err := run(name, args...); err != nil {
			t.Fatal(err)
		}
	}
	command("go", "build", "-ldflags", "-X main.fixtureVersion="+version, "-o", executable, "./testdata")
	plist := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>` +
		`<key>CFBundleExecutable</key><string>RobinBeacon</string>` +
		`<key>CFBundleIdentifier</key><string>test.beacon</string>` +
		`<key>CFBundleShortVersionString</key><string>` + version + `</string></dict></plist>`
	if err := os.WriteFile(filepath.Join(bundle, "Contents", "Info.plist"), []byte(plist), 0600); err != nil {
		t.Fatal(err)
	}
	command("/usr/bin/codesign", "--force", "--sign", "-", bundle)
	return executable
}

func TestAppUpdateReplacesWholeBundleAndRestoresFailedStartup(t *testing.T) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	release := t.TempDir()
	updated := fixtureApp(t, filepath.Join(release, "Renamed.app"), "2")
	files := map[string][]byte{}
	if files["robin-beacon-darwin-universal"], err = os.ReadFile(updated); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(release, bundleAsset)
	if _, err := run("/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", filepath.Join(release, "Renamed.app"), archive); err != nil {
		t.Fatal(err)
	}
	if files[bundleAsset], err = os.ReadFile(archive); err != nil {
		t.Fatal(err)
	}
	manifest := "# robin-beacon-version: v2.0.0\n"
	for name, data := range files {
		manifest += fmt.Sprintf("%x  %s\n", sha256.Sum256(data), name)
	}
	files["SHA256SUMS.beacon"] = []byte(manifest)
	files["SHA256SUMS.beacon.sig"] = []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(manifest))))
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(files[filepath.Base(r.URL.Path)])
	}))
	defer server.Close()

	for _, fail := range []bool{true, false} {
		t.Run(fmt.Sprintf("fail=%v", fail), func(t *testing.T) {
			dir := t.TempDir()
			bundle := filepath.Join(dir, "Beacon.app")
			target := fixtureApp(t, bundle, "1")
			staged, err := checkAndStage(context.Background(), "v1.0.0", "v2.0.0", server.URL,
				base64.StdEncoding.EncodeToString(public), target, server.Client())
			if err != nil {
				t.Fatal(err)
			}
			if err := verifyStaged(packagePath(staged.Path), staged.PackageSHA256); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			nonce := strings.Repeat("a", 32)
			cmd := exec.CommandContext(ctx, staged.Path, "--beacon-apply", "--beacon-target", target,
				"--beacon-marker", staged.Path+".ready", "--beacon-nonce", nonce)
			cmd.Env = append(os.Environ(),
				"BEACON_TEST_LOCK="+filepath.Join(dir, "lock"),
				"BEACON_TEST_STOP="+filepath.Join(dir, "stop"),
				"BEACON_TEST_DONE="+filepath.Join(dir, "done"),
				"BEACON_TEST_RESTARTED="+filepath.Join(dir, "restarted"))
			want := "<string>2</string>"
			if fail {
				cmd.Env = append(cmd.Env, "BEACON_TEST_FAIL=1")
				want = "<string>1</string>"
			}
			output, err := cmd.CombinedOutput()
			if (err != nil) != fail {
				t.Fatalf("apply: %v: %s", err, output)
			}
			if fail {
				waitForFile(t, filepath.Join(dir, "restarted"))
			} else {
				if err := os.WriteFile(filepath.Join(dir, "stop"), nil, 0600); err != nil {
					t.Fatal(err)
				}
				waitForFile(t, filepath.Join(dir, "done"))
			}
			plist, err := os.ReadFile(filepath.Join(bundle, "Contents", "Info.plist"))
			if err != nil || !strings.Contains(string(plist), want) {
				t.Fatalf("wrong app version installed: %v: %s", err, plist)
			}
			if _, err := run("/usr/bin/codesign", "--verify", "--deep", "--strict", bundle); err != nil {
				t.Fatalf("the installed app's signature is broken: %v", err)
			}
			if left, _ := filepath.Glob(filepath.Join(bundle, ".robin-beacon-*")); len(left) != 0 {
				t.Fatalf("update files were left behind: %v", left)
			}
		})
	}
}
