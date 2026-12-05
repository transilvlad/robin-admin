//go:build linux

package autostart

import (
	"strings"
	"testing"
)

func TestDesktopEntryEscapesExecutable(t *testing.T) {
	entry, err := desktopEntry(`/home/user/My Beacon/$app%"name`)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(entry, `Exec="/home/user/My Beacon/\$app%%\"name"`) {
		t.Fatalf("unsafe desktop entry: %s", entry)
	}
	if _, err := desktopEntry("/tmp/a\nb"); err == nil {
		t.Fatal("accepted newline in executable path")
	}
}
