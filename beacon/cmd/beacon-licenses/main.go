package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

type module struct {
	Path    string
	Version string
	Dir     string
	Main    bool
	Replace *module
}

func main() {
	targetOS := flag.String("goos", "", "target operating system")
	targetArch := flag.String("goarch", "", "target architecture")
	output := flag.String("output", "", "directory for dependency license files")
	flag.Parse()
	if *targetOS == "" || *targetArch == "" || *output == "" {
		log.Fatal("provide -goos, -goarch and -output")
	}
	if err := collect(*targetOS, *targetArch, *output); err != nil {
		log.Fatal(err)
	}
}

func collect(targetOS, targetArch, output string) error {
	cmd := exec.Command("go", "list", "-deps", "-json", ".")
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GOOS=") && !strings.HasPrefix(entry, "GOARCH=") &&
			!strings.HasPrefix(entry, "CGO_ENABLED=") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	cgo := "0"
	if targetOS == "darwin" {
		cgo = "1"
	}
	cmd.Env = append(cmd.Env, "GOOS="+targetOS, "GOARCH="+targetArch, "CGO_ENABLED="+cgo)
	data, err := cmd.Output()
	if err != nil {
		var failure *exec.ExitError
		if errors.As(err, &failure) && len(failure.Stderr) > 0 {
			return fmt.Errorf("list release dependencies: %w: %s", err, strings.TrimSpace(string(failure.Stderr)))
		}
		return fmt.Errorf("list release dependencies: %w", err)
	}
	if err := os.MkdirAll(output, 0755); err != nil {
		return err
	}
	if err := copyNotices(runtime.GOROOT(), output, "go-standard-library"); err != nil {
		return err
	}
	seen := make(map[string]bool)
	decoder := json.NewDecoder(bytes.NewReader(data))
	for {
		var pkg struct{ Module *module }
		if err := decoder.Decode(&pkg); errors.Is(err, io.EOF) {
			break
		} else if err != nil {
			return fmt.Errorf("read dependency list: %w", err)
		}
		m := pkg.Module
		if m == nil || m.Main || seen[m.Path+"@"+m.Version] {
			continue
		}
		seen[m.Path+"@"+m.Version] = true
		dir := m.Dir
		if m.Replace != nil {
			dir = m.Replace.Dir
		}
		prefix := strings.NewReplacer("/", "_", "\\", "_", ":", "_").Replace(m.Path + "@" + m.Version)
		if err := copyNotices(dir, output, prefix); err != nil {
			return fmt.Errorf("%s: %w", m.Path, err)
		}
	}
	return nil
}

func copyNotices(dir, output, prefix string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	foundLicense := false
	for _, entry := range entries {
		name := strings.ToUpper(entry.Name())
		license := name == "LICENSE" || strings.HasPrefix(name, "LICENSE.") || strings.HasPrefix(name, "LICENSE-") ||
			name == "COPYING" || strings.HasPrefix(name, "COPYING.")
		notice := name == "NOTICE" || strings.HasPrefix(name, "NOTICE.") || name == "PATENTS"
		if entry.IsDir() || (!license && !notice) {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(output, prefix+"-"+entry.Name()), data, 0644); err != nil {
			return err
		}
		foundLicense = foundLicense || license
	}
	if !foundLicense {
		return errors.New("no license file found")
	}
	return nil
}
