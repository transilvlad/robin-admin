//go:build linux || darwin

package main

import (
	"os"
	"syscall"
)

func logFileIdentity(info os.FileInfo) (uint64, uint64) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0
	}
	return uint64(stat.Dev), uint64(stat.Ino)
}

// ownerOf is who a file belongs to, nil where that is not known.
func ownerOf(info os.FileInfo) *fileOwner {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	return &fileOwner{uid: int(stat.Uid), gid: int(stat.Gid)}
}
