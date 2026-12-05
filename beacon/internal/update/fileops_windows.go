//go:build windows

package update

import (
	"errors"
	"os"
	"time"

	"golang.org/x/sys/windows"
)

func retryFileOperation(operation func() error) error {
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := operation()
		if err == nil || (!errors.Is(err, windows.ERROR_SHARING_VIOLATION) &&
			!errors.Is(err, windows.ERROR_ACCESS_DENIED)) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func renameExecutable(source, target string) error {
	return retryFileOperation(func() error { return os.Rename(source, target) })
}

func removeExecutable(path string) error {
	return retryFileOperation(func() error { return os.Remove(path) })
}
