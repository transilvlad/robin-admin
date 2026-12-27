//go:build linux

package autostart

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func desktopEntry(executable string) (string, error) {
	if strings.ContainsAny(executable, "\r\n\x00") {
		return "", errors.New("executable path cannot contain a newline")
	}
	escaped := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "$", `\$`, "`", "\\`", "%", "%%").Replace(executable)
	return "[Desktop Entry]\nType=Application\nName=" + branding.Name + "\nExec=\"" + escaped +
		"\"\nTerminal=false\nX-GNOME-Autostart-enabled=true\n", nil
}

func entry() (string, []byte, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return "", nil, err
	}
	executable, err := os.Executable()
	if err != nil {
		return "", nil, err
	}
	content, err := desktopEntry(executable)
	return filepath.Join(config, "autostart", "robin-beacon.desktop"), []byte(content), err
}
