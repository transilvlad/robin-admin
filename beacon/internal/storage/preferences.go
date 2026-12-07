package storage

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const (
	notificationsEnabledFile = "notifications-enabled"
	alertsEnabledFile        = "alerts-enabled"
	alertCursorFile          = "alerts-cursor"
)

func (s *Store) NotificationsEnabled() (bool, error) {
	return s.flag(notificationsEnabledFile, "notification preference")
}

func (s *Store) SetNotificationsEnabled(enabled bool) error {
	return s.setFlag(notificationsEnabledFile, "notification preference", enabled)
}

func (s *Store) AlertsEnabled() (bool, error) {
	return s.flag(alertsEnabledFile, "alert preference")
}

func (s *Store) SetAlertsEnabled(enabled bool) error {
	return s.setFlag(alertsEnabledFile, "alert preference", enabled)
}

type alertCursor struct {
	DeviceID string `json:"deviceId"`
	Cursor   int64  `json:"cursor"`
}

// AlertCursor returns nil when no position was saved for this device.
func (s *Store) AlertCursor(deviceID string) (*int64, error) {
	path := filepath.Join(s.dir, alertCursorFile)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read alert position: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() > 1024 {
		return nil, errors.New("alert position must be a small regular file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read alert position: %w", err)
	}
	var saved alertCursor
	if json.Unmarshal(data, &saved) != nil || saved.DeviceID != deviceID || saved.Cursor < 0 {
		return nil, nil
	}
	return &saved.Cursor, nil
}

func (s *Store) SetAlertCursor(deviceID string, cursor int64) error {
	if err := s.ensureDirectory(); err != nil {
		return err
	}
	data, err := json.Marshal(alertCursor{DeviceID: deviceID, Cursor: cursor})
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(s.dir, ".alerts-cursor-*")
	if err != nil {
		return fmt.Errorf("save alert position: %w", err)
	}
	defer os.Remove(file.Name())
	if _, err := file.Write(data); err != nil {
		file.Close()
		return fmt.Errorf("save alert position: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("save alert position: %w", err)
	}
	if err := os.Rename(file.Name(), filepath.Join(s.dir, alertCursorFile)); err != nil {
		return fmt.Errorf("save alert position: %w", err)
	}
	return nil
}

func (s *Store) ClearAlertCursor() error {
	if err := removeIfPresent(filepath.Join(s.dir, alertCursorFile)); err != nil {
		return fmt.Errorf("clear alert position: %w", err)
	}
	return nil
}

func (s *Store) flag(name, label string) (bool, error) {
	info, err := os.Lstat(filepath.Join(s.dir, name))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read %s: %w", label, err)
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("%s must be a regular file", label)
	}
	return true, nil
}

func (s *Store) setFlag(name, label string, enabled bool) error {
	current, err := s.flag(name, label)
	if err != nil || current == enabled {
		return err
	}
	path := filepath.Join(s.dir, name)
	if !enabled {
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("disable %s: %w", label, err)
		}
		return nil
	}
	if err := s.ensureDirectory(); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("enable %s: %w", label, err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("save %s: %w", label, errors.Join(err, os.Remove(path)))
	}
	return nil
}

func (s *Store) ensureDirectory() error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return fmt.Errorf("create Beacon configuration directory: %w", err)
	}
	info, err := os.Lstat(s.dir)
	if err != nil {
		return fmt.Errorf("inspect Beacon configuration directory: %w", err)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("Beacon configuration directory must be a directory, not a symlink")
	}
	return nil
}
