package update

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"golang.org/x/mod/semver"
)

const maxManifest = 1 << 20
const maxBinary = 128 << 20

type Staged struct {
	Path    string
	Target  string
	Version string
	SHA256  string
	// PackageSHA256 is set when the whole macOS app was staged beside Path.
	PackageSHA256 string
}

// Remove deletes the staged files of an update that will not be installed.
func (staged *Staged) Remove() error {
	return errors.Join(removeStaged(staged.Path), removeStaged(packagePath(staged.Path)))
}

func removeStaged(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func ParsePublicKey(value string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(value))
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("Beacon update signing public key is missing or invalid")
	}
	return ed25519.PublicKey(raw), nil
}

func assetName() (string, error) {
	switch runtime.GOOS {
	case "windows":
		return "robin-beacon-windows-" + runtime.GOARCH + ".exe", nil
	case "linux":
		return "robin-beacon-linux-" + runtime.GOARCH, nil
	case "darwin":
		return "robin-beacon-darwin-universal", nil
	default:
		return "", errors.New("updates are unavailable on this platform")
	}
}

// CheckAndStage accepts only the exact newer server version and verifies the signed digest first.
func CheckAndStage(ctx context.Context, current, targetVersion, baseURL, publicKey string) (*Staged, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	client := &http.Client{
		Timeout: 2 * time.Minute,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 || req.URL.Scheme != "https" || req.URL.User != nil {
				return errors.New("unsafe update redirect")
			}
			return nil
		},
	}
	return checkAndStage(ctx, current, targetVersion, baseURL, publicKey, executable, client)
}

func checkAndStage(ctx context.Context, current, targetVersion, baseURL, publicKey, executable string, client *http.Client) (*Staged, error) {
	if !semver.IsValid(current) || !semver.IsValid(targetVersion) || semver.Canonical(targetVersion) != targetVersion {
		return nil, errors.New("Beacon update requires exact semantic release versions")
	}
	if semver.Compare(targetVersion, current) <= 0 {
		return nil, nil
	}
	key, err := ParsePublicKey(publicKey)
	if err != nil {
		return nil, err
	}
	base, err := url.Parse(baseURL)
	if err != nil || base == nil || base.Scheme != "https" || base.Host == "" ||
		base.User != nil || base.RawQuery != "" || base.Fragment != "" {
		return nil, errors.New("Beacon update URL must be HTTPS without credentials, query, or fragment")
	}
	asset, err := assetName()
	if err != nil {
		return nil, err
	}
	downloadURL := func(name string) string {
		u := *base
		u.Path = strings.TrimSuffix(base.Path, "/") + "/download/" + targetVersion + "/" + name
		u.RawPath = ""
		return u.String()
	}
	manifest, err := downloadSmall(ctx, client, downloadURL("SHA256SUMS.beacon"), maxManifest)
	if err != nil {
		return nil, fmt.Errorf("download update manifest: %w", err)
	}
	signatureText, err := downloadSmall(ctx, client, downloadURL("SHA256SUMS.beacon.sig"), 1024)
	if err != nil {
		return nil, fmt.Errorf("download update signature: %w", err)
	}
	signature, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(signatureText)))
	if err != nil || !ed25519.Verify(key, manifest, signature) {
		return nil, errors.New("Beacon update signature is invalid")
	}
	expected, err := checksumFor(manifest, asset, targetVersion)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(executable)
	if err != nil {
		return nil, fmt.Errorf("inspect current executable: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Beacon executable must be a regular file to update")
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	file, err := os.CreateTemp(filepath.Dir(executable), ".robin-beacon-update-*"+suffix)
	if err != nil {
		return nil, fmt.Errorf("stage update beside executable: %w", err)
	}
	staged := &Staged{Path: file.Name(), Target: executable, Version: targetVersion, SHA256: expected}
	succeeded := false
	defer func() {
		_ = file.Close()
		if !succeeded {
			_ = staged.Remove()
		}
	}()
	if err := downloadVerified(ctx, client, downloadURL(asset), expected, info.Mode().Perm(), file); err != nil {
		return nil, err
	}
	if runtime.GOOS == "darwin" && bundleContents(executable) != "" {
		if staged.PackageSHA256, err = checksumFor(manifest, bundleAsset, targetVersion); err != nil {
			return nil, err
		}
		archive, err := os.OpenFile(packagePath(staged.Path), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, fmt.Errorf("stage the updated app: %w", err)
		}
		defer archive.Close()
		if err := downloadVerified(ctx, client, downloadURL(bundleAsset), staged.PackageSHA256, 0600, archive); err != nil {
			return nil, err
		}
	}
	succeeded = true
	return staged, nil
}

// downloadVerified saves the asset to file and closes it once its checksum matches.
func downloadVerified(ctx context.Context, client *http.Client, target, expected string, mode os.FileMode, file *os.File) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("download update: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("download update: HTTP %d", response.StatusCode)
	}
	digest := sha256.New()
	n, err := io.Copy(io.MultiWriter(file, digest), io.LimitReader(response.Body, maxBinary+1))
	if err != nil {
		return fmt.Errorf("save update: %w", err)
	}
	if n == 0 || n > maxBinary {
		return errors.New("Beacon update has an invalid size")
	}
	if !strings.EqualFold(hex.EncodeToString(digest.Sum(nil)), expected) {
		return errors.New("Beacon update checksum does not match the signed manifest")
	}
	if err := file.Chmod(mode); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	return file.Close()
}

func downloadSmall(ctx context.Context, client *http.Client, target string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	response, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errors.New("update metadata exceeds its size limit")
	}
	return data, nil
}

func checksumFor(manifest []byte, asset, version string) (string, error) {
	lines := strings.Split(strings.TrimSpace(string(manifest)), "\n")
	if len(lines) < 2 || lines[0] != "# robin-beacon-version: "+version {
		return "", errors.New("signed update manifest does not match the server version")
	}
	var found string
	for _, line := range lines[1:] {
		fields := strings.Fields(line)
		if len(fields) != 2 || len(fields[0]) != 64 || filepath.Base(fields[1]) != fields[1] {
			return "", errors.New("invalid signed update manifest")
		}
		if _, err := hex.DecodeString(fields[0]); err != nil {
			return "", errors.New("invalid signed update checksum")
		}
		if fields[1] == asset {
			if found != "" {
				return "", errors.New("duplicate update asset in signed manifest")
			}
			found = fields[0]
		}
	}
	if found == "" {
		return "", errors.New("signed manifest does not contain this platform")
	}
	return found, nil
}
