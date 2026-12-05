//go:build !windows

package update

import "os"

func renameExecutable(source, target string) error { return os.Rename(source, target) }
func removeExecutable(path string) error           { return os.Remove(path) }
