package main

import (
	"context"
	"errors"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// isPrivateKeyFile reports whether a managed file holds a private key (Rspamd
// DKIM keys), which must not be world-readable.
func isPrivateKeyFile(rel string) bool {
	return strings.HasSuffix(rel, ".key") || strings.HasPrefix(rel, "dkim/")
}

// writePrivateKey writes a key for Rspamd that no other user of this host can
// read at any time: only the agent when the key is copied on into a container
// (stagedOnly), else also the Rspamd group. A file already closed to other
// users, or given to a group by hand, keeps its owner, group and mode. When
// neither _rspamd nor rspamd exists on this host, or the agent may not give the
// file to it, the key is written readable as before, so signing never breaks
// because the key became unreadable.
func writePrivateKey(path string, content []byte, stagedOnly bool) error {
	if stagedOnly {
		return writeFileAtomic(path, content)
	}
	mode, owner := os.FileMode(0o644), (*fileOwner)(nil)
	info, err := os.Stat(path)
	switch {
	case err == nil:
		mode, owner = info.Mode().Perm(), ownerOf(info)
	case !os.IsNotExist(err):
		return err
	}
	if mode&0o004 != 0 && (owner == nil || owner.gid == os.Getegid()) {
		if gid, ok := rspamdGroup(); ok {
			shared := fileOwner{uid: -1, gid: gid}
			if owner != nil {
				shared.uid = owner.uid
			}
			err := replaceFile(path, content, mode&^0o007|0o040, &shared)
			if err == nil {
				return nil
			}
			log.Printf("robin-agent: could not give %s to the Rspamd group: %v", path, err)
		}
	}
	if err := replaceFile(path, content, mode, owner); err != nil {
		return err
	}
	if mode&0o077 == 0 && owner != nil && owner.uid == os.Geteuid() {
		log.Printf("robin-agent: warning: only the agent's own user can read the DKIM key %s, as it was before: give it to Rspamd's user or group unless Rspamd runs as that user", path)
	}
	if mode&0o004 != 0 {
		log.Printf("robin-agent: warning: every user of this host can read the DKIM key %s: it could not be given to a _rspamd or rspamd group. Set its owner and mode by hand; the agent keeps them", path)
	}
	return nil
}

// writeManagedFile writes a managed file as a whole, so a service that reads it
// during an apply, or after the agent was killed in one, never finds half of it.
// A file that was there keeps its owner and group, and its mode when keepMode.
func writeManagedFile(path string, content []byte, mode os.FileMode, keepMode bool) error {
	var owner *fileOwner
	info, err := os.Stat(path)
	switch {
	case err == nil:
		owner = ownerOf(info)
		if keepMode {
			mode = info.Mode().Perm()
		}
	case !os.IsNotExist(err):
		return err
	}
	return replaceFile(path, content, mode, owner)
}

// replaceFile writes a file as a whole with a mode and, when not nil, an owner.
// An agent that may not give files away, or not replace this one, writes into
// the file in place when that is the owner's already, so it stays so.
func replaceFile(path string, content []byte, mode os.FileMode, owner *fileOwner) error {
	// A link stays one: what it points to is replaced.
	if real, err := filepath.EvalSymlinks(path); err == nil {
		path = real
	}
	err := writeFileAtomicAs(path, content, func(temporary string) error {
		info, err := os.Stat(temporary)
		if err != nil {
			return err
		}
		if !ownedBy(info, owner) {
			if err := chownFile(temporary, owner.uid, owner.gid); err != nil {
				return err
			}
		}
		return os.Chmod(temporary, mode)
	})
	if err == nil {
		return nil
	}
	// Any other failure, such as a full disk, would lose what is there.
	if !errors.Is(err, os.ErrPermission) && !errors.Is(err, syscall.EBUSY) {
		return err
	}
	info, statErr := os.Stat(path)
	if statErr != nil || !ownedBy(info, owner) {
		return err
	}
	if err := os.WriteFile(path, content, mode); err != nil {
		return err
	}
	if info.Mode().Perm() != mode {
		return os.Chmod(path, mode)
	}
	return nil
}

// ownedBy reports whether a file is owner's, or no owner is asked for.
func ownedBy(info os.FileInfo, owner *fileOwner) bool {
	if owner == nil {
		return true
	}
	is := ownerOf(info)
	return is != nil && is.uid == owner.uid && is.gid == owner.gid
}

func rspamdGroup() (int, bool) {
	for _, name := range []string{"_rspamd", "rspamd"} {
		group, err := lookupGroup(name)
		if err != nil {
			continue
		}
		if gid, err := strconv.Atoi(group.Gid); err == nil {
			return gid, true
		}
	}
	return 0, false
}

// copyPrivateKeyIn copies a key for Rspamd into its container. docker cp gives
// the copy the source's mode and the agent does not know who Rspamd runs as
// there, so the source is readable, in a directory only the agent can enter. A
// copy there that is closed to other users keeps its owner and mode.
func copyPrivateKeyIn(ctx context.Context, t *applyTarget, content []byte, destPath string, had containerFile) error {
	if had.existed && had.mode&0o004 == 0 {
		had.content = content
		return writeContainerFile(ctx, t.cli, t.container, destPath, had, t.ownerIn(had))
	}
	dir, err := os.MkdirTemp("", "robin-agent-key-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	source := filepath.Join(dir, "key")
	if err := os.WriteFile(source, content, 0o644); err != nil {
		return err
	}
	_, err = runContainerCommand(ctx, []string{t.cli, "cp", source, t.container + ":" + destPath})
	return err
}

// postgresDSNAndEnv moves a password out of a postgres:// DSN into PGPASSWORD,
// so it does not appear on the psql command line (visible in ps and /proc).
// Other DSN forms are returned unchanged.
func postgresDSNAndEnv(dsn string) (string, []string) {
	parsed, err := url.Parse(dsn)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.User == nil {
		return dsn, os.Environ()
	}
	password, ok := parsed.User.Password()
	if !ok {
		return dsn, os.Environ()
	}
	parsed.User = url.User(parsed.User.Username())
	return parsed.String(), append(os.Environ(), "PGPASSWORD="+password)
}
