//go:build windows

package notifications

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

type windowsSettingsError struct {
	message string
}

func (e *windowsSettingsError) Error() string {
	return e.message
}

func (e *windowsSettingsError) OpenSettings() error {
	target, err := windows.UTF16PtrFromString("ms-settings:notifications")
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, target, nil, nil, windows.SW_SHOWNORMAL)
}

func Send(ctx context.Context, message string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ensureWindowsShortcut(); err != nil {
		return err
	}
	return showWindowsToast(ctx, branding.WindowsAppID, message)
}

func showWindowsToast(ctx context.Context, appID, message string) error {
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsToastScript)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Env = append(os.Environ(), "ROBIN_BEACON_TOAST_APP_ID="+appID, "ROBIN_BEACON_TOAST_TITLE="+branding.Name, "ROBIN_BEACON_TOAST_MESSAGE="+message)
	output, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return windowsToastError(strings.TrimSpace(string(output)), err)
}

func windowsToastError(output string, cause error) error {
	switch output {
	case "NOTIFICATION_SETTING:DisabledForUser":
		return &windowsSettingsError{message: "Windows notifications are off; enable them in Settings > System > Notifications"}
	case "NOTIFICATION_SETTING:DisabledForApplication":
		return &windowsSettingsError{message: branding.Name + " notifications are off in Windows settings"}
	case "NOTIFICATION_SETTING:DisabledByGroupPolicy":
		return errors.New("Windows notifications are disabled by group policy")
	case "NOTIFICATION_SETTING:DisabledByManifest":
		return errors.New("Windows notifications are disabled by the application configuration")
	}
	if output != "" {
		return fmt.Errorf("show desktop notification: %s: %w", output, cause)
	}
	return fmt.Errorf("show desktop notification: %w", cause)
}

const windowsToastScript = `
$ErrorActionPreference = 'Stop'
try {
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')
    [void]$xml.GetElementsByTagName('text').Item(0).AppendChild($xml.CreateTextNode($env:ROBIN_BEACON_TOAST_TITLE))
    [void]$xml.GetElementsByTagName('text').Item(1).AppendChild($xml.CreateTextNode($env:ROBIN_BEACON_TOAST_MESSAGE))
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:ROBIN_BEACON_TOAST_APP_ID)
    $sent = $false
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        try {
            $setting = $notifier.get_Setting()
            break
        } catch {
            if ($_.Exception.InnerException.HResult -ne -2147023728) { throw }
            if (-not $sent) {
                $notifier.Show($toast)
                $sent = $true
            }
            if ($attempt -eq 9) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
    if ($setting.ToString() -ne 'Enabled') {
        [Console]::Error.WriteLine('NOTIFICATION_SETTING:' + $setting.ToString())
        exit 2
    }
    if (-not $sent) { $notifier.Show($toast) }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
`
