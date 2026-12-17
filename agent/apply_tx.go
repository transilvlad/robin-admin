package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// errToolMissing marks an apply step whose command is not installed here.
type errToolMissing struct{ tool string }

func (e errToolMissing) Error() string { return e.tool + " is not installed here" }

// runApplyCommand runs one postconf, validate or reload step. Tests replace it.
var runApplyCommand = func(ctx context.Context, argv []string) ([]byte, error) {
	if _, err := exec.LookPath(argv[0]); err != nil {
		return nil, errToolMissing{tool: argv[0]}
	}
	return captureProcess(ctx, argv, true)
}

// runContainerCommand runs a container CLI command (cp, inspect, exec rm) on
// the agent's host. Tests replace it.
var runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
	return captureProcess(ctx, argv, true)
}

// fileBackup is a managed file's state before an apply changed it.
type fileBackup struct {
	target  string // path on the agent's filesystem
	dest    string // path in the container, or "" when not copied in
	existed bool
	content []byte
	mode    os.FileMode
}

// applyTarget is one place a service's config is applied: the service itself
// or one of its replicas.
type applyTarget struct {
	name           string // the container, or the exec prefix, for messages
	cli, container string // set when files are copied into a container
	// running is false for a replica whose container is stopped: it takes the
	// files and loads them when it starts, so nothing is run in it.
	running  bool
	execArgv func([]string) []string
	// postconf holds main.cf values to restore: "key=value" to set again, or a
	// bare key that was unset before and is removed again.
	postconf  []string
	postconfX []string
}

// applyTx records what an apply changes, so a failed validation or reload
// puts the previous config back instead of leaving it for the next restart.
type applyTx struct {
	targets []*applyTarget
	backups []fileBackup
}

func (tx *applyTx) backup(target, dest string) error {
	b := fileBackup{target: target, dest: dest}
	info, err := os.Stat(target)
	switch {
	case err == nil:
		data, err := os.ReadFile(target)
		if err != nil {
			return err
		}
		b.existed, b.content, b.mode = true, data, info.Mode().Perm()
	case !os.IsNotExist(err):
		return err
	}
	tx.backups = append(tx.backups, b)
	return nil
}

// rememberPostconf records the current main.cf values of keys an apply is
// about to set or remove. `postconf -n` prints only explicitly set keys.
func (t *applyTarget) rememberPostconf(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	out, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-n"}, keys...)))
	if err != nil {
		return err
	}
	set := map[string]bool{}
	for _, line := range strings.Split(string(out), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok || strings.Contains(line, "warning:") {
			continue
		}
		key = strings.TrimSpace(key)
		set[key] = true
		t.postconf = append(t.postconf, key+"="+strings.TrimSpace(value))
	}
	for _, key := range keys {
		if !set[key] {
			t.postconfX = append(t.postconfX, key)
		}
	}
	return nil
}

// rollback restores every changed file and main.cf value. It runs on its own
// timeout because the apply's context may be what ran out. It returns a note
// for the status message.
func (tx *applyTx) rollback() string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var failed []string
	for i := len(tx.backups) - 1; i >= 0; i-- {
		if err := tx.restore(ctx, tx.backups[i]); err != nil {
			failed = append(failed, fmt.Sprintf("%s (%v)", tx.backups[i].target, err))
		}
	}
	changed := len(tx.backups) > 0
	for _, t := range tx.targets {
		mainCf := "main.cf"
		if t != tx.targets[0] {
			mainCf += " in " + t.name
		}
		if len(t.postconf) > 0 {
			if _, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-e"}, t.postconf...))); err != nil {
				failed = append(failed, fmt.Sprintf("%s (%v)", mainCf, err))
			}
		}
		if len(t.postconfX) > 0 {
			if _, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-X"}, t.postconfX...))); err != nil {
				failed = append(failed, fmt.Sprintf("%s (%v)", mainCf, err))
			}
		}
		changed = changed || len(t.postconf) > 0 || len(t.postconfX) > 0
	}
	if !changed {
		return ""
	}
	if len(failed) > 0 {
		return "could not restore " + strings.Join(failed, ", ")
	}
	return "previous config restored"
}

func (tx *applyTx) restore(ctx context.Context, b fileBackup) error {
	if !b.existed {
		if err := os.Remove(b.target); err != nil && !os.IsNotExist(err) {
			return err
		}
	} else {
		if err := os.WriteFile(b.target, b.content, b.mode); err != nil {
			return err
		}
		// WriteFile keeps the mode of a file that still exists.
		if err := os.Chmod(b.target, b.mode); err != nil {
			return err
		}
	}
	if b.dest == "" {
		return nil
	}
	var failed []string
	for _, t := range tx.targets {
		if t.container == "" {
			continue
		}
		var err error
		if b.existed {
			_, err = runContainerCommand(ctx, []string{t.cli, "cp", b.target, t.container + ":" + b.dest})
		} else {
			err = removeInContainer(ctx, t.cli, t.container, b.dest)
		}
		if err != nil {
			failed = append(failed, fmt.Sprintf("%s: %v", t.container, err))
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

// removeInContainer deletes a file in the container. Minimal images ship no
// rm, so it falls back to emptying the file, which every managed service
// reads as no settings.
func removeInContainer(ctx context.Context, cli, container, dest string) error {
	if _, err := runContainerCommand(ctx, []string{cli, "exec", container, "rm", "-f", dest}); err == nil {
		return nil
	}
	empty, err := os.CreateTemp("", "robin-agent-empty-")
	if err != nil {
		return err
	}
	empty.Close()
	defer os.Remove(empty.Name())
	if err := os.Chmod(empty.Name(), 0o644); err != nil {
		return err
	}
	_, err = runContainerCommand(ctx, []string{cli, "cp", empty.Name(), container + ":" + dest})
	return err
}

// postconfKeys returns the keys of `key=value` postconf arguments.
func postconfKeys(args []string) []string {
	keys := make([]string, 0, len(args))
	for _, arg := range args {
		key, _, _ := strings.Cut(arg, "=")
		keys = append(keys, key)
	}
	return keys
}
