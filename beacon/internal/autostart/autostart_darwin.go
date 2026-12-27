//go:build darwin

package autostart

import (
	"bytes"
	"encoding/xml"
	"os"
	"path/filepath"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func entry() (string, []byte, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", nil, err
	}
	executable, err := os.Executable()
	if err != nil {
		return "", nil, err
	}
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(executable)); err != nil {
		return "", nil, err
	}
	content := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + branding.MacOSBundleID + `</string>
<key>ProgramArguments</key><array><string>` + escaped.String() + `</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
`
	return filepath.Join(home, "Library", "LaunchAgents", branding.MacOSBundleID+".plist"), []byte(content), nil
}
