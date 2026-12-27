//go:build windows

package notifications

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func TestWindowsNotificationErrors(t *testing.T) {
	tests := []struct {
		output      string
		wantMessage string
		wantOpen    bool
	}{
		{output: "NOTIFICATION_SETTING:DisabledForUser", wantMessage: "Windows notifications are off", wantOpen: true},
		{output: "NOTIFICATION_SETTING:DisabledForApplication", wantMessage: branding.Name + " notifications are off", wantOpen: true},
		{output: "NOTIFICATION_SETTING:DisabledByGroupPolicy", wantMessage: "disabled by group policy"},
		{output: "NOTIFICATION_SETTING:DisabledByManifest", wantMessage: "disabled by the application configuration"},
		{output: "unexpected failure", wantMessage: "unexpected failure"},
		{output: "", wantMessage: "process failed"},
	}
	for _, tc := range tests {
		t.Run(tc.wantMessage, func(t *testing.T) {
			err := windowsToastError(tc.output, errors.New("process failed"))
			if err == nil || !strings.Contains(err.Error(), tc.wantMessage) {
				t.Fatalf("got %v, want an error containing %q", err, tc.wantMessage)
			}
			var settings interface{ OpenSettings() error }
			if got := errors.As(fmt.Errorf("delivery: %w", err), &settings); got != tc.wantOpen {
				t.Fatalf("settings action available = %v, want %v", got, tc.wantOpen)
			}
		})
	}
}

func TestCanceledWindowsNotificationDoesNotRegister(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Send(ctx, "test"); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context cancellation", err)
	}
}

func TestWindowsShortcutPreservesExistingFiles(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), branding.Name+".lnk")
	if err := ensureWindowsShortcutAt(path, executable, branding.WindowsAppID); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := ensureWindowsShortcutAt(path, executable, branding.WindowsAppID); err != nil {
		t.Fatalf("reusing the shortcut failed: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatalf("reusing the shortcut changed it: %v", err)
	}
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`(New-Object -ComObject WScript.Shell).CreateShortcut($env:ROBIN_BEACON_TEST_SHORTCUT).TargetPath`)
	cmd.Env = append(os.Environ(), "ROBIN_BEACON_TEST_SHORTCUT="+path)
	target, err := cmd.CombinedOutput()
	if err != nil || !strings.EqualFold(strings.TrimSpace(string(target)), executable) {
		t.Fatalf("shortcut target = %q, err = %v; want %q", target, err, executable)
	}

	if err := ensureWindowsShortcutAt(path, executable, "Other.Application"); err == nil {
		t.Fatal("an existing shortcut with a different app ID must not be overwritten")
	}
	if err := ensureWindowsShortcutAt(path, executable+".moved", branding.WindowsAppID); err == nil {
		t.Fatal("a shortcut to another executable must not be silently reused")
	}
	after, err = os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatalf("the existing shortcut was overwritten: %v", err)
	}
}

func TestWindowsToastReportsDisabledSystemNotifications(t *testing.T) {
	if os.Getenv("BEACON_TEST_WINDOWS_REGISTRATION") != "1" {
		t.Skip("requires a temporary Start Menu registration")
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\PushNotifications`, registry.QUERY_VALUE)
	if errors.Is(err, registry.ErrNotExist) {
		t.Skip("no system notification preference")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer key.Close()
	enabled, _, err := key.GetIntegerValue("ToastEnabled")
	if errors.Is(err, registry.ErrNotExist) || enabled != 0 {
		t.Skip("system notifications are not disabled")
	}
	if err != nil {
		t.Fatal(err)
	}
	programs, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0)
	if err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("RobinBeacon.Test.%d.%d", os.Getpid(), time.Now().UnixNano())
	path := filepath.Join(programs, id+".lnk")
	if err := ensureWindowsShortcutAt(path, executable, id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Remove(path); err != nil {
			t.Errorf("remove temporary Start Menu shortcut: %v", err)
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err = showWindowsToast(ctx, id, "test")
	var settings interface{ OpenSettings() error }
	if err == nil || !strings.Contains(err.Error(), "Windows notifications are off") || !errors.As(err, &settings) {
		t.Fatalf("expected a disabled-notifications error, got %v", err)
	}
}
