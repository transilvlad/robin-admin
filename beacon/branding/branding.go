// Package branding holds the name, identifiers and icon a fork may change.
package branding

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
)

//go:embed branding.json
var config []byte

// Icon is a square PNG.
//
//go:embed icon.png
var Icon []byte

type Brand struct {
	Name          string `json:"name"`
	MacOSBundleID string `json:"macosBundleId"`
	WindowsAppID  string `json:"windowsAppId"`
}

var current = mustParse(config)

var (
	Name          = current.Name
	MacOSBundleID = current.MacOSBundleID
	WindowsAppID  = current.WindowsAppID
)

// The name becomes a file name and part of XML, desktop entries and scripts, so
// characters with a meaning in any of them are refused rather than escaped.
var (
	namePattern = regexp.MustCompile(`^[\p{L}\p{N}]([\p{L}\p{N} _-]{0,46}[\p{L}\p{N}])?$`)
	idPattern   = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)
)

func parse(data []byte) (Brand, error) {
	var brand Brand
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&brand); err != nil {
		return brand, fmt.Errorf("read branding.json: %w", err)
	}
	if !namePattern.MatchString(brand.Name) {
		return brand, fmt.Errorf("branding.json: name %q must be 1 to 48 letters, digits, spaces, hyphens or underscores", brand.Name)
	}
	if !idPattern.MatchString(brand.MacOSBundleID) || len(brand.MacOSBundleID) > 128 {
		return brand, fmt.Errorf("branding.json: macosBundleId %q must look like com.example.beacon", brand.MacOSBundleID)
	}
	if !idPattern.MatchString(brand.WindowsAppID) || len(brand.WindowsAppID) > 128 {
		return brand, fmt.Errorf("branding.json: windowsAppId %q must look like Example.Beacon", brand.WindowsAppID)
	}
	return brand, nil
}

func mustParse(data []byte) Brand {
	brand, err := parse(data)
	if err != nil {
		panic(err)
	}
	return brand
}
