//go:build darwin

package update

import (
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
)

func run(name string, args ...string) (string, error) {
	output, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
	}
	return string(output), nil
}

func extractPackage(archive, dir string) error {
	_, err := run("/usr/bin/ditto", "-x", "-k", archive, dir)
	return err
}

// teamID returns the Apple developer team that signed the app, or "" for an ad hoc or unsigned app.
func teamID(bundle string) string {
	output, err := run("/usr/bin/codesign", "--display", "--verbose=2", bundle)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(output, "\n") {
		if team, found := strings.CutPrefix(line, "TeamIdentifier="); found && team != "not set" {
			return strings.TrimSpace(team)
		}
	}
	return ""
}

func checkPublisher(current, updated string) error {
	if _, err := run("/usr/bin/codesign", "--verify", "--deep", "--strict", updated); err != nil {
		return fmt.Errorf("the updated app's signature is invalid: %w", err)
	}
	if team := teamID(current); team != "" && team != teamID(updated) {
		return errors.New("the updated app is not signed by the publisher of this one")
	}
	return nil
}

// resignBundle is for versions that staged only the executable. Theirs were all signed ad hoc.
func resignBundle(executable string) error {
	contents := bundleContents(executable)
	if contents == "" {
		return nil
	}
	_, err := run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", filepath.Dir(contents))
	return err
}
