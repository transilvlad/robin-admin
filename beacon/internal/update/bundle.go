package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The packaged app is published for downloads and covered by the same signed manifest.
const bundleAsset = "robin-beacon-darwin-universal.zip"

func packagePath(stage string) string { return stage + ".zip" }

// bundleContents returns the Contents directory of the macOS app holding the executable, or "".
func bundleContents(executable string) string {
	macos := filepath.Dir(executable)
	contents := filepath.Dir(macos)
	if filepath.Base(macos) != "MacOS" || filepath.Base(contents) != "Contents" ||
		!strings.HasSuffix(filepath.Dir(contents), ".app") {
		return ""
	}
	return contents
}

// replaceBundle swaps the whole Contents directory, because a publisher's signature
// covers every file in the app and does not survive a change to one of them.
func replaceBundle(target, stage string) (installation, error) {
	contents := bundleContents(target)
	bundle := filepath.Dir(contents)
	work := filepath.Join(bundle, filepath.Base(stage)+".work")
	if err := os.Mkdir(work, 0700); err != nil {
		return installation{}, fmt.Errorf("prepare the updated app: %w", err)
	}
	fail := func(err error) (installation, error) {
		return installation{}, errors.Join(err, os.Remove(packagePath(stage)), os.RemoveAll(work))
	}
	if err := extractPackage(packagePath(stage), work); err != nil {
		return fail(fmt.Errorf("extract the updated app: %w", err))
	}
	apps, err := filepath.Glob(filepath.Join(work, "*.app"))
	if err != nil || len(apps) != 1 {
		return fail(errors.New("the update must contain exactly one app"))
	}
	info, err := os.Lstat(filepath.Join(apps[0], "Contents", "MacOS", filepath.Base(target)))
	if err != nil || !info.Mode().IsRegular() {
		return fail(errors.New("the updated app does not contain the Beacon executable"))
	}
	if err := checkPublisher(bundle, apps[0]); err != nil {
		return fail(err)
	}
	previous := filepath.Join(work, "previous")
	if err := os.Rename(contents, previous); err != nil {
		return fail(fmt.Errorf("back up the current app: %w", err))
	}
	restore := func() error {
		if err := os.RemoveAll(contents); err != nil {
			return fmt.Errorf("remove failed update: %w", err)
		}
		if err := os.Rename(previous, contents); err != nil {
			return fmt.Errorf("restore the previous app: %w", err)
		}
		return errors.Join(os.Remove(packagePath(stage)), os.RemoveAll(work))
	}
	if err := os.Rename(filepath.Join(apps[0], "Contents"), contents); err != nil {
		return installation{}, errors.Join(fmt.Errorf("install the updated app: %w", err), restore())
	}
	// The new version looks for the running helper beside itself, then deletes it.
	if err := os.Rename(filepath.Join(previous, "MacOS", filepath.Base(stage)), stage); err != nil {
		return installation{}, errors.Join(fmt.Errorf("move the update helper: %w", err), restore())
	}
	return installation{restore: restore, finish: func() error { return os.RemoveAll(work) }}, nil
}
