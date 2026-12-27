// Command beacon-branding prints the validated branding as KEY=value lines for the release build.
package main

import (
	"fmt"

	"github.com/transilvlad/robin-admin/beacon/branding"
)

func main() {
	fmt.Printf("BEACON_NAME=%s\nBEACON_MACOS_BUNDLE_ID=%s\n", branding.Name, branding.MacOSBundleID)
}
