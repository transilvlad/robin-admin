//go:build darwin

package update

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
)

func resignBundle(executable string) error {
	macos := filepath.Dir(executable)
	contents := filepath.Dir(macos)
	bundle := filepath.Dir(contents)
	if filepath.Base(macos) != "MacOS" || filepath.Base(contents) != "Contents" || !strings.HasSuffix(bundle, ".app") {
		return nil
	}
	if output, err := exec.Command("/usr/bin/codesign", "--force", "--deep", "--sign", "-", bundle).CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}
