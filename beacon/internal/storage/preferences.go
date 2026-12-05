package storage

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const notificationsEnabledFile = "notifications-enabled"

func (s *Store) NotificationsEnabled() (bool, error) {
	info, err := os.Lstat(filepath.Join(s.dir, notificationsEnabledFile))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read notification preference: %w", err)
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("notification preference must be a regular file")
	}
	return true, nil
}

func (s *Store) SetNotificationsEnabled(enabled bool) error {
	current, err := s.NotificationsEnabled()
	if err != nil || current == enabled {
		return err
	}
	path := filepath.Join(s.dir, notificationsEnabledFile)
	if !enabled {
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("disable notifications: %w", err)
		}
		return nil
	}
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
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("enable notifications: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("save notification preference: %w", errors.Join(err, os.Remove(path)))
	}
	return nil
}
