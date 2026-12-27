package update

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/transilvlad/robin-admin/beacon/internal/instance"
)

var noncePattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

func validatePaths(stage, target, marker, nonce string) error {
	if !filepath.IsAbs(stage) || !filepath.IsAbs(target) || filepath.Dir(stage) != filepath.Dir(target) ||
		!strings.HasPrefix(filepath.Base(stage), ".robin-beacon-update-") || marker != stage+".ready" ||
		!noncePattern.MatchString(nonce) || stage == target {
		return errors.New("invalid staged update paths")
	}
	info, err := os.Lstat(stage)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("staged update is not a regular file")
	}
	return nil
}

// Begin launches the verified update as a helper; the current instance must then quit.
func Begin(staged *Staged) error {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	nonce := hex.EncodeToString(random[:])
	marker := staged.Path + ".ready"
	if err := validatePaths(staged.Path, staged.Target, marker, nonce); err != nil {
		return err
	}
	if err := verifyStaged(staged.Path, staged.SHA256); err != nil {
		return err
	}
	if staged.PackageSHA256 != "" {
		if err := verifyStaged(packagePath(staged.Path), staged.PackageSHA256); err != nil {
			return err
		}
	}
	cmd := exec.Command(staged.Path, "--beacon-apply", "--beacon-target", staged.Target,
		"--beacon-marker", marker, "--beacon-nonce", nonce)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start update helper: %w", err)
	}
	return cmd.Process.Release()
}

func verifyStaged(path, expected string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	digest := sha256.New()
	_, err = io.Copy(digest, file)
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	if !strings.EqualFold(hex.EncodeToString(digest.Sum(nil)), expected) {
		return errors.New("staged Beacon update no longer matches its signed checksum")
	}
	return nil
}

func waitForInstance(ctx context.Context, lockDir string) (func(), error) {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	var last error
	for {
		release, err := instance.Lock(lockDir)
		if err == nil {
			return release, nil
		}
		last = err
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("wait for Beacon to exit: %w", last)
		case <-ticker.C:
		}
	}
}

// Apply replaces the stopped executable and restores it if the new process does not become ready.
func Apply(target, marker, nonce, lockDir string) error {
	stage, err := os.Executable()
	if err != nil {
		return err
	}
	if err := validatePaths(stage, target, marker, nonce); err != nil {
		return err
	}
	waitCtx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	release, err := waitForInstance(waitCtx, lockDir)
	cancel()
	if err != nil {
		return err
	}
	installed, err := install(target, stage)
	release()
	if err != nil {
		return errors.Join(err, restartPrevious(target))
	}
	cmd := exec.Command(target, "--beacon-confirm", marker, "--beacon-nonce", nonce)
	if err := cmd.Start(); err != nil {
		return rollback(target, installed, lockDir, fmt.Errorf("start updated Beacon: %w", err))
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	timer := time.NewTimer(45 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if data, err := os.ReadFile(marker); err == nil && string(data) == nonce {
				if err := os.Remove(marker); err != nil {
					return fmt.Errorf("update started but its confirmation could not be removed: %w", err)
				}
				if err := installed.finish(); err != nil {
					return fmt.Errorf("update started but its backup could not be removed: %w", err)
				}
				return nil
			}
		case err := <-exited:
			return rollback(target, installed, lockDir, fmt.Errorf("updated Beacon exited before becoming ready: %v", err))
		case <-timer.C:
			_ = cmd.Process.Kill()
			<-exited
			return rollback(target, installed, lockDir, errors.New("updated Beacon did not become ready"))
		}
	}
}

// installation is an update in place that can still be undone.
type installation struct {
	restore, finish func() error
}

func install(target, stage string) (installation, error) {
	if bundleContents(target) != "" {
		if _, err := os.Lstat(packagePath(stage)); err == nil {
			return replaceBundle(target, stage)
		} else if !errors.Is(err, os.ErrNotExist) {
			return installation{}, err
		}
	}
	backup := stage + ".backup"
	if err := replace(target, stage, backup); err != nil {
		return installation{}, err
	}
	if err := resignBundle(target); err != nil {
		return installation{}, errors.Join(fmt.Errorf("sign updated application: %w", err), restore(target, backup))
	}
	return installation{
		restore: func() error { return restore(target, backup) },
		finish:  func() error { return os.Remove(backup) },
	}, nil
}

func replace(target, stage, backup string) error {
	info, err := os.Lstat(target)
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("current Beacon executable is not a regular file")
	}
	if _, err := os.Lstat(backup); !errors.Is(err, os.ErrNotExist) {
		return errors.New("update backup path already exists")
	}
	if err := renameExecutable(target, backup); err != nil {
		return fmt.Errorf("back up current Beacon: %w", err)
	}
	if err := copyExecutable(stage, target, info.Mode().Perm()); err != nil {
		restoreErr := renameExecutable(backup, target)
		return errors.Join(err, restoreErr)
	}
	return nil
}

func copyExecutable(source, target string, mode os.FileMode) error {
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	output, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	success := false
	defer func() {
		_ = output.Close()
		if !success {
			_ = os.Remove(target)
		}
	}()
	if _, err := io.Copy(output, input); err != nil {
		return err
	}
	if err := output.Sync(); err != nil {
		return err
	}
	if err := output.Close(); err != nil {
		return err
	}
	success = true
	return nil
}

func restore(target, backup string) error {
	if err := removeExecutable(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove failed update: %w", err)
	}
	if err := renameExecutable(backup, target); err != nil {
		return fmt.Errorf("restore previous Beacon executable: %w", err)
	}
	if err := resignBundle(target); err != nil {
		return fmt.Errorf("re-sign restored application: %w", err)
	}
	return nil
}

func rollback(target string, installed installation, lockDir string, cause error) error {
	waitCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	release, err := waitForInstance(waitCtx, lockDir)
	if err != nil {
		return errors.Join(cause, err)
	}
	if err := installed.restore(); err != nil {
		release()
		return errors.Join(cause, err)
	}
	release()
	if err := restartPrevious(target); err != nil {
		return errors.Join(cause, err)
	}
	return fmt.Errorf("%w; the previous version was restored", cause)
}

func restartPrevious(target string) error {
	cmd := exec.Command(target)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("restart previous Beacon: %w", err)
	}
	return cmd.Process.Release()
}

// ConfirmReady is called only after the new tray and stored session are ready.
func ConfirmReady(marker, nonce string) error {
	target, err := os.Executable()
	if err != nil {
		return err
	}
	stage := strings.TrimSuffix(marker, ".ready")
	if err := validatePaths(stage, target, marker, nonce); err != nil {
		return err
	}
	file, err := os.OpenFile(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err := file.WriteString(nonce); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	go func() {
		for i := 0; i < 120; i++ {
			if err := os.Remove(stage); err == nil || errors.Is(err, os.ErrNotExist) {
				return
			}
			time.Sleep(500 * time.Millisecond)
		}
	}()
	return nil
}
