package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCopyNoticesRequiresAndIncludesLicense(t *testing.T) {
	source, destination := t.TempDir(), t.TempDir()
	if err := copyNotices(source, destination, "module"); err == nil {
		t.Fatal("accepted a dependency without a license")
	}
	for _, name := range []string{"LICENSE", "NOTICE", "PATENTS", "README.md"} {
		if err := os.WriteFile(filepath.Join(source, name), []byte(name), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := copyNotices(source, destination, "module"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"LICENSE", "NOTICE", "PATENTS"} {
		data, err := os.ReadFile(filepath.Join(destination, "module-"+name))
		if err != nil || string(data) != name {
			t.Fatalf("missing %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(destination, "module-README.md")); !os.IsNotExist(err) {
		t.Fatal("included unrelated dependency files")
	}
}
