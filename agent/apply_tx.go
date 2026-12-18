package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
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

// runContainerCommand runs a container CLI command (cp, inspect, exec rm,
// restart) on the agent's host. Each gets its own time, so a container
// runtime that hangs does not hold the apply for all of its own; a restart
// first waits for the container to stop. Tests replace it.
var runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
	limit := containerCommandTimeout
	if len(argv) > 1 && argv[1] == "restart" {
		limit = containerRestartTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	return captureProcess(ctx, argv, true)
}

// Tests shorten these.
var (
	containerCommandTimeout = 30 * time.Second
	containerRestartTimeout = 2 * time.Minute
)

// fileBackup is a managed file's state before an apply changed it.
type fileBackup struct {
	target  string // path on the agent's filesystem
	dest    string // path in the container, or "" when not copied in
	existed bool
	content []byte
	mode    os.FileMode
	// inContainer is the file as each container had it, which is what goes
	// back: the agent's own copy may be older, or missing, and a managed file
	// such as clamd.conf replaces one the image ships.
	inContainer map[string]containerFile
}

// containerFile is a file's state in one container.
type containerFile struct {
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
	running bool
	id      string // the container's ID, which changes when it is recreated
	// restart: the container is restarted to load the config.
	restart bool
	// restoreFailed: a rollback could not put all of its config back.
	restoreFailed bool
	// keyOwner: who Robin runs as in the container, once a DKIM key was
	// copied in for it, so a restored key is Robin's again.
	keyOwner *fileOwner
	execArgv func([]string) []string
	// postconf holds main.cf values to restore: "key=value" to set again, or a
	// bare key that was unset before and is removed again.
	postconf  []string
	postconfX []string
	// The file the service's ready check reads, as the container had it and
	// as applied: it runs on the new one once restarted for it. Nil when not
	// known, or not applied.
	previousConf, newConf []byte
	onNewConf             bool
}

// runsOn returns the ready file the container's service runs on.
func (t *applyTarget) runsOn() []byte {
	if t.onNewConf {
		return t.newConf
	}
	return t.previousConf
}

// applyTx records what an apply changes, so a failed validation or reload
// puts the previous config back instead of leaving it for the next restart.
type applyTx struct {
	targets []*applyTarget
	backups []fileBackup
}

func (tx *applyTx) backup(ctx context.Context, target, dest string) error {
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
	if dest != "" {
		for _, t := range tx.targets {
			if t.container == "" {
				continue
			}
			file, err := readContainerFile(ctx, t.cli, t.container, dest)
			if err != nil {
				return err
			}
			if b.inContainer == nil {
				b.inContainer = map[string]containerFile{}
			}
			b.inContainer[t.container] = file
		}
	}
	tx.backups = append(tx.backups, b)
	return nil
}

// readContainerFile reads a file in a container, through the container CLI,
// without running anything inside it.
func readContainerFile(ctx context.Context, cli, container, dest string) (containerFile, error) {
	out, err := runContainerCommand(ctx, []string{cli, "cp", container + ":" + dest, "-"})
	if err != nil {
		if fileMissing(out) {
			return containerFile{}, nil
		}
		return containerFile{}, fmt.Errorf("%s cp %s:%s: %v: %s", cli, container, dest, err, strings.TrimSpace(truncate(out, 200)))
	}
	archive := tar.NewReader(bytes.NewReader(out))
	header, err := archive.Next()
	if err != nil {
		return containerFile{}, fmt.Errorf("%s cp %s:%s: %v", cli, container, dest, err)
	}
	// Restoring a link or a directory as a file would break the service.
	if header.Typeflag != tar.TypeReg {
		return containerFile{}, fmt.Errorf("%s in %s is not a regular file", dest, container)
	}
	content, err := io.ReadAll(archive)
	if err != nil {
		return containerFile{}, fmt.Errorf("%s cp %s:%s: %v", cli, container, dest, err)
	}
	return containerFile{existed: true, content: content, mode: header.FileInfo().Mode().Perm()}, nil
}

// fileMissing reports whether `cp` failed because the container has no such
// file: "Could not find the file" from Docker, "No such container:path" from
// older Docker clients, "no such file or directory" from Podman. "No such
// container" alone means the container is gone, which is an error.
func fileMissing(out []byte) bool {
	lower := strings.ToLower(string(out))
	return strings.Contains(lower, "could not find the file") || strings.Contains(lower, "no such container:path") ||
		strings.Contains(lower, "no such file")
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

// restartWhere marks for a restart each running container whose copy of the
// file last backed up, as changed says, the apply changes: a container that
// has every file already, such as a replica beside a recreated one, keeps
// running.
func (tx *applyTx) restartWhere(changed func(had containerFile) bool) {
	b := tx.backups[len(tx.backups)-1]
	for _, t := range tx.targets {
		if t.container != "" && t.running && changed(b.inContainer[t.container]) {
			t.restart = true
		}
	}
}

// rollback restores every changed file and main.cf value. It runs on its own
// timeout, as the apply's context may be what ran out, with the time the apply
// gives each target to take the files. It returns a note for the status
// message.
func (tx *applyTx) rollback() string {
	ctx, cancel := context.WithTimeout(context.Background(), applyTargetTimeout*time.Duration(max(1, len(tx.targets))))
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
				t.restoreFailed = true
				failed = append(failed, fmt.Sprintf("%s (%v)", mainCf, err))
			}
		}
		if len(t.postconfX) > 0 {
			if _, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-X"}, t.postconfX...))); err != nil {
				t.restoreFailed = true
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

// restore puts a file back where the agent stages it and in each container,
// each from its own copy, so one failing does not keep the others back.
func (tx *applyTx) restore(ctx context.Context, b fileBackup) error {
	var failed []string
	if err := tx.restoreStaged(b); err != nil {
		failed = append(failed, err.Error())
	}
	for _, t := range tx.targets {
		if b.dest == "" || t.container == "" {
			continue
		}
		var err error
		if file := b.inContainer[t.container]; file.existed {
			var owner *fileOwner
			if isPrivateKeyFile(b.dest) {
				owner = t.keyOwner
			}
			err = writeContainerFile(ctx, t.cli, t.container, b.dest, file, owner)
		} else {
			err = removeInContainer(ctx, t.cli, t.container, b.dest)
		}
		if err != nil {
			t.restoreFailed = true
			failed = append(failed, fmt.Sprintf("%s: %v", t.container, err))
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

// restoreStaged puts back the agent's own copy of a file.
func (tx *applyTx) restoreStaged(b fileBackup) error {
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
	return nil
}

// writeContainerFile puts a file's earlier content and mode back in a
// container, for owner when not nil and not root.
func writeContainerFile(ctx context.Context, cli, container, dest string, file containerFile, owner *fileOwner) error {
	staged, err := os.CreateTemp("", "robin-agent-restore-")
	if err != nil {
		return err
	}
	defer os.Remove(staged.Name())
	_, err = staged.Write(file.content)
	if closeErr := staged.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	// docker cp gives the copy the source's mode.
	if err := os.Chmod(staged.Name(), file.mode); err != nil {
		return err
	}
	argv := []string{cli, "cp", staged.Name(), container + ":" + dest}
	if owner != nil && !owner.isRoot() {
		if err := chownFile(staged.Name(), owner.uid, owner.gid); err != nil {
			return err
		}
		argv = []string{cli, "cp", "-a", staged.Name(), container + ":" + dest}
	}
	_, err = runContainerCommand(ctx, argv)
	return err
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
