//go:build darwin

package autostart

import (
	"bytes"
	"encoding/xml"
	"os"
	"path/filepath"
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
<key>Label</key><string>com.robin-admin.beacon</string>
<key>ProgramArguments</key><array><string>` + escaped.String() + `</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
`
	return filepath.Join(home, "Library", "LaunchAgents", "com.robin-admin.beacon.plist"), []byte(content), nil
}
