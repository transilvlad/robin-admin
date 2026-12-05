package storage

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"

	"github.com/transilvlad/robin-admin/beacon/internal/api"
	"github.com/zalando/go-keyring"
)

var ErrNotFound = errors.New("no Beacon device is signed in")
var tokenPattern = regexp.MustCompile(`^rbn_[A-Za-z0-9_-]{43}$`)
var idPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

const service = "Robin Beacon"
const account = "device"
const fallbackFile = "credentials.json"
const pendingSignOutFile = "signout.pending"

type Credentials struct {
	ServerURL string `json:"serverUrl"`
	DeviceID  string `json:"deviceId"`
	Token     string `json:"token"`
}

type Backend interface {
	Get(service, user string) (string, error)
	Set(service, user, secret string) error
	Delete(service, user string) error
}

type systemBackend struct{}

func (systemBackend) Get(service, user string) (string, error) { return keyring.Get(service, user) }
func (systemBackend) Set(service, user, secret string) error {
	return keyring.Set(service, user, secret)
}
func (systemBackend) Delete(service, user string) error { return keyring.Delete(service, user) }

type Store struct {
	dir           string
	backend       Backend
	allowFallback bool
}

func Default() (*Store, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return nil, fmt.Errorf("find configuration directory: %w", err)
	}
	return New(filepath.Join(dir, "robin-beacon"), systemBackend{}, runtime.GOOS == "linux"), nil
}

func New(dir string, backend Backend, allowFallback bool) *Store {
	return &Store{dir: dir, backend: backend, allowFallback: allowFallback}
}

func (s *Store) Directory() string { return s.dir }

func validate(credentials Credentials) error {
	if _, err := api.ParseServerURL(credentials.ServerURL); err != nil {
		return fmt.Errorf("invalid stored server URL: %w", err)
	}
	if !tokenPattern.MatchString(credentials.Token) || !idPattern.MatchString(credentials.DeviceID) {
		return errors.New("invalid stored device credentials")
	}
	return nil
}

func decode(value []byte) (Credentials, error) {
	var credentials Credentials
	if err := json.Unmarshal(value, &credentials); err != nil {
		return credentials, fmt.Errorf("invalid stored credentials: %w", err)
	}
	return credentials, validate(credentials)
}

// Load returns whether the Linux private-file fallback is in use or the keyring is unavailable.
func (s *Store) Load() (Credentials, bool, error) {
	if s.allowFallback {
		pending, err := s.pendingSignOut()
		if err != nil {
			return Credentials{}, false, err
		}
		if pending {
			if err := s.finishSignOut(); err != nil {
				return Credentials{}, true, fmt.Errorf("finish removing previous credentials: %w", err)
			}
			return Credentials{}, false, ErrNotFound
		}
		data, err := s.readFallback()
		if err == nil {
			credentials, err := decode(data)
			return credentials, true, err
		}
		if !errors.Is(err, os.ErrNotExist) {
			return Credentials{}, true, err
		}
	}
	value, keyringErr := s.backend.Get(service, account)
	if keyringErr == nil {
		credentials, err := decode([]byte(value))
		return credentials, false, err
	}
	if !s.allowFallback && !errors.Is(keyringErr, keyring.ErrNotFound) {
		return Credentials{}, false, fmt.Errorf("read system keyring: %w", keyringErr)
	}
	return Credentials{}, s.allowFallback && !errors.Is(keyringErr, keyring.ErrNotFound), ErrNotFound
}

// Save returns true when a 0600 file was needed because the Linux keyring was unavailable.
func (s *Store) Save(credentials Credentials) (bool, error) {
	if err := validate(credentials); err != nil {
		return false, err
	}
	data, err := json.Marshal(credentials)
	if err != nil {
		return false, err
	}
	if err := s.backend.Set(service, account, string(data)); err == nil {
		if err := removeIfPresent(filepath.Join(s.dir, fallbackFile)); err != nil {
			return false, fmt.Errorf("remove old fallback credential: %w", err)
		}
		if s.allowFallback {
			if err := removeIfPresent(filepath.Join(s.dir, pendingSignOutFile)); err != nil {
				return false, fmt.Errorf("clear pending sign-out: %w", err)
			}
		}
		return false, nil
	} else if !s.allowFallback {
		return false, fmt.Errorf("store in system keyring: %w", err)
	}
	if err := s.writeFallback(data); err != nil {
		return true, err
	}
	if err := removeIfPresent(filepath.Join(s.dir, pendingSignOutFile)); err != nil {
		return true, fmt.Errorf("clear pending sign-out: %w", err)
	}
	return true, nil
}

func (s *Store) Delete() error {
	if s.allowFallback {
		if err := s.markPendingSignOut(); err != nil {
			return fmt.Errorf("protect pending sign-out: %w", err)
		}
		return s.finishSignOut()
	}
	keyringErr := s.backend.Delete(service, account)
	if keyringErr != nil && !errors.Is(keyringErr, keyring.ErrNotFound) {
		return fmt.Errorf("delete system keyring credential: %w", keyringErr)
	}
	return nil
}

func removeIfPresent(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (s *Store) pendingSignOut() (bool, error) {
	info, err := os.Lstat(filepath.Join(s.dir, pendingSignOutFile))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := s.ensurePrivateDirectory(); err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return false, errors.New("pending sign-out marker must be a private regular file")
	}
	return true, nil
}

func (s *Store) markPendingSignOut() error {
	if err := s.ensurePrivateDirectory(); err != nil {
		return err
	}
	pending, err := s.pendingSignOut()
	if err != nil || pending {
		return err
	}
	file, err := os.OpenFile(filepath.Join(s.dir, pendingSignOutFile), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return file.Close()
}

func (s *Store) finishSignOut() error {
	keyringErr := s.backend.Delete(service, account)
	fileErr := removeIfPresent(filepath.Join(s.dir, fallbackFile))
	if keyringErr != nil && !errors.Is(keyringErr, keyring.ErrNotFound) {
		keyringErr = fmt.Errorf("delete system keyring credential: %w", keyringErr)
	} else {
		keyringErr = nil
	}
	if fileErr != nil {
		fileErr = fmt.Errorf("delete fallback credential: %w", fileErr)
	}
	if err := errors.Join(keyringErr, fileErr); err != nil {
		return err
	}
	if err := removeIfPresent(filepath.Join(s.dir, pendingSignOutFile)); err != nil {
		return fmt.Errorf("clear pending sign-out: %w", err)
	}
	return nil
}

func (s *Store) ensurePrivateDirectory() error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return fmt.Errorf("create Beacon configuration directory: %w", err)
	}
	info, err := os.Lstat(s.dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0077 != 0 {
		return errors.New("Beacon configuration directory must be private and not a symlink")
	}
	return nil
}

func (s *Store) readFallback() ([]byte, error) {
	path := filepath.Join(s.dir, fallbackFile)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if err := s.ensurePrivateDirectory(); err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 16384 {
		return nil, errors.New("Beacon credential file must be a private regular file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read fallback credential: %w", err)
	}
	return data, nil
}

func (s *Store) writeFallback(data []byte) error {
	if err := s.ensurePrivateDirectory(); err != nil {
		return err
	}
	file, err := os.CreateTemp(s.dir, ".credentials-*")
	if err != nil {
		return fmt.Errorf("create fallback credential: %w", err)
	}
	defer os.Remove(file.Name())
	if err := file.Chmod(0600); err != nil {
		file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		return fmt.Errorf("write fallback credential: %w", err)
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), filepath.Join(s.dir, fallbackFile)); err != nil {
		return fmt.Errorf("save fallback credential: %w", err)
	}
	return nil
}
