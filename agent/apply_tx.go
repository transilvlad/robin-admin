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
	"path/filepath"
	"slices"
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
	owner   *fileOwner
	// inContainer is the file as each container had it, which is what goes
	// back: the agent's own copy may be older, or missing, and a managed file
	// such as clamd.conf replaces one the image ships.
	inContainer map[string]containerFile
	// name is the managed file name, and kept where it was not the agent's (see
	// unrestored.Kept) before a claim: putting it back makes it so again.
	name string
	kept []string
}

// containerFile is a file's state in one container.
type containerFile struct {
	existed bool
	content []byte
	mode    os.FileMode
	owner   *fileOwner
}

// unrestored is what a failed apply could not put back. It is kept with the
// agent's state until a config is applied: that puts it back first, and Robin
// Admin is not told before then that the config applied earlier is in place.
type unrestored struct {
	Files    []unrestoredFile     `json:"files,omitempty"`
	Postconf []unrestoredPostconf `json:"postconf,omitempty"`
	// Restart lists the IDs of containers that may still run on the failed config.
	Restart []string `json:"restart,omitempty"`
	// Kept lists, by managed file name, where the agent has not overwritten a
	// file that was there without it: a container, or "" for the agent's own
	// filesystem. The agent never removes that file.
	Kept map[string][]string `json:"kept,omitempty"`
	// Into holds the ID of each container Kept speaks of.
	Into map[string]string `json:"into,omitempty"`
}

// unrestoredFile is a file as it was, on the agent's filesystem or, with a
// container, in there.
type unrestoredFile struct {
	Path        string      `json:"path"`
	Container   string      `json:"container,omitempty"`
	ContainerID string      `json:"containerId,omitempty"`
	Existed     bool        `json:"existed"`
	Content     []byte      `json:"content,omitempty"`
	Mode        os.FileMode `json:"mode,omitempty"`
	Owner       *[2]int     `json:"owner,omitempty"` // uid and gid
}

// unrestoredPostconf holds main.cf values as applyTarget does.
type unrestoredPostconf struct {
	Target      string   `json:"target"`
	ContainerID string   `json:"containerId,omitempty"`
	Set         []string `json:"set,omitempty"`
	Unset       []string `json:"unset,omitempty"`
}

func keptOwner(owner *fileOwner) *[2]int {
	if owner == nil {
		return nil
	}
	return &[2]int{owner.uid, owner.gid}
}

func (f unrestoredFile) owner() *fileOwner {
	if f.Owner == nil {
		return nil
	}
	return &fileOwner{uid: f.Owner[0], gid: f.Owner[1]}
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
	// unset is the main.cf keys this apply removes.
	unset []string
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
	// reloaded: a service was told to load the new config, so it may run on it
	// although its files are back.
	reloaded bool
	// left is what is not back yet, of this apply or an earlier one, if any.
	left *unrestored
	// begun: the state on disk says the apply is under way. record writes there
	// what the next agent needs if this one is killed, when that changed: the
	// files claimed, kept (see unrestored.Kept) and the main.cf keys to unset.
	begun     bool
	record    func()
	recorded  string
	names     []string
	kept      map[string][]string
	into      map[string]string
	unsetting []unrestoredPostconf
	// putBack is what finishRollback put back, which the next agent does again.
	putBack []unrestoredFile
	// missed is main.cf values for containers that did not run when they were
	// to be given them, and stopped the IDs of those that do not run now.
	missed  []unrestoredPostconf
	stopped []string
}

// keepImageFiles marks as kept (see unrestored.Kept) each applied file of the
// service in a container the agent has not copied it into: one recreated since.
// A file the same as the agent's own copy is the agent's, on a volume.
func (tx *applyTx) keepImageFiles(ctx context.Context, s state, serviceID string, paths func(name string) (target, dest string, ok bool)) error {
	into := map[string]string{}
	for _, t := range tx.targets {
		if t.container == "" {
			continue
		}
		into[t.container] = t.id
		if tx.copiedInto(s, serviceID, t) {
			continue
		}
		for _, name := range s.AppliedFiles[serviceID] {
			target, dest, ok := paths(name)
			if !ok {
				continue
			}
			places := slices.DeleteFunc(slices.Clone(tx.kept[name]), func(p string) bool { return p == t.container })
			file, err := readContainerFile(ctx, t.cli, t.container, dest)
			if err != nil {
				return err
			}
			own, err := os.ReadFile(target)
			if err != nil && !os.IsNotExist(err) {
				return err
			}
			if file.existed && (err != nil || slices.Contains(places, "") || !bytes.Equal(file.content, own)) {
				places = append(places, t.container)
			}
			tx.keep(name, places)
		}
	}
	tx.into = into
	return nil
}

// copiedInto reports whether applied files in the container are the agent's.
func (tx *applyTx) copiedInto(s state, serviceID string, t *applyTarget) bool {
	if s.FilesIn[serviceID][t.container] == t.id {
		return true
	}
	if tx.left != nil && tx.left.Into[t.container] != "" {
		return tx.left.Into[t.container] == t.id // by an apply that was interrupted
	}
	if s.FilesIn[serviceID] != nil {
		return false
	}
	// Applied by an agent that did not keep FilesIn, nor the ID of a container
	// that missed main.cf changes.
	id, ok := s.AppliedContainers[serviceID][t.container]
	return !ok || id == t.id
}

// places returns where a file was: "" for the agent's own filesystem, and
// containers by name.
func (b fileBackup) places() []string {
	var places []string
	if b.existed {
		places = append(places, "")
	}
	for container, file := range b.inContainer {
		if file.existed {
			places = append(places, container)
		}
	}
	slices.Sort(places)
	return places
}

// claim records, before the file last backed up is written anywhere, that it
// is the agent's from now on, except where one is that the agent did not write.
func (tx *applyTx) claim(name string, wrote bool) {
	b := &tx.backups[len(tx.backups)-1]
	b.name = name
	for _, place := range b.places() {
		if !wrote || slices.Contains(tx.kept[name], place) {
			b.kept = append(b.kept, place)
		}
	}
	if !slices.Contains(tx.names, name) {
		tx.names = append(tx.names, name)
	}
	tx.keep(name, b.kept)
}

func (tx *applyTx) keep(name string, places []string) {
	if len(places) == 0 {
		delete(tx.kept, name)
	} else {
		if tx.kept == nil {
			tx.kept = map[string][]string{}
		}
		tx.kept[name] = places
	}
	if tx.record != nil {
		tx.record()
	}
}

// overwritten records that the file last claimed is the agent's in this place too.
func (tx *applyTx) overwritten(name, place string) {
	b := tx.backups[len(tx.backups)-1]
	file := b.target
	if place != "" {
		file = b.dest
	}
	if slices.ContainsFunc(tx.putBack, func(f unrestoredFile) bool { return f.Container == place && f.Path == file }) {
		return // put back first by the next agent, and not the agent's then
	}
	tx.keep(name, slices.DeleteFunc(slices.Clone(tx.kept[name]), func(p string) bool { return p == place }))
}

// written returns the content of the file last backed up from where the agent
// wrote it, and whether it is anywhere.
func (tx *applyTx) written(name string) ([]byte, bool) {
	b := tx.backups[len(tx.backups)-1]
	for _, place := range b.places() {
		if slices.Contains(tx.kept[name], place) {
			continue
		}
		if place == "" {
			return b.content, true
		}
		return b.inContainer[place].content, true
	}
	return nil, false
}

// hasKeysOf reports whether the target was given the main.cf keys of the .cf
// file last backed up: it holds the agent's file, or did when it was applied
// (filesIn). In a container recreated since, main.cf is its image's.
func (tx *applyTx) hasKeysOf(name string, filesIn map[string]string, t *applyTarget) bool {
	if t.container == "" {
		return true
	}
	file := tx.backups[len(tx.backups)-1].inContainer[t.container]
	return !slices.Contains(tx.kept[name], t.container) && (file.existed || filesIn[t.container] == t.id)
}

func (tx *applyTx) notBack() *unrestored {
	if tx.left == nil {
		tx.left = &unrestored{}
	}
	return tx.left
}

// finishRollback puts back what an earlier apply could not. What was in a
// container that is gone since, or recreated, went with it. A stopped container
// gets its main.cf values once it runs, and does not hold up the others.
func (tx *applyTx) finishRollback(ctx context.Context) error {
	target := func(name, id string) *applyTarget {
		for _, t := range tx.targets {
			if t.name == name && t.id == id {
				return t
			}
		}
		return nil
	}
	var failed []string
	var files []unrestoredFile
	postconf := tx.missed
	tx.missed = nil
	if tx.left != nil {
		files, postconf = tx.left.Files, append(slices.Clone(postconf), tx.left.Postconf...)
		tx.left.Files, tx.left.Postconf = nil, nil
	}
	for _, f := range files {
		var err error
		if f.Container == "" {
			err = restoreHostFile(f.Path, f.Existed, f.Content, f.Mode, f.owner())
		} else if t := target(f.Container, f.ContainerID); t != nil {
			err = t.restoreFile(ctx, f.Path, containerFile{existed: f.Existed, content: f.Content, mode: f.Mode, owner: f.owner()})
		}
		if err != nil {
			tx.left.Files = append(tx.left.Files, f)
			failed = append(failed, strings.TrimPrefix(f.Container+": ", ": ")+f.Path+" ("+err.Error()+")")
		} else if f.Existed && (f.Container == "" || target(f.Container, f.ContainerID) != nil) {
			tx.putBack = append(tx.putBack, f)
		}
	}
	for _, p := range postconf {
		if p.ContainerID != "" && slices.Contains(tx.stopped, p.ContainerID) {
			tx.missed = append(tx.missed, p)
			continue
		}
		t := target(p.Target, p.ContainerID)
		if t == nil {
			continue
		}
		if err := t.restorePostconf(ctx, p.Set, p.Unset); err != nil {
			left := tx.notBack()
			left.Postconf = append(left.Postconf, p)
			failed = append(failed, fmt.Sprintf("main.cf in %s (%v)", p.Target, err))
		}
	}
	if len(failed) > 0 {
		return errors.New("the config before a failed one is still not all back: " + strings.Join(failed, ", "))
	}
	return nil
}

// restorePostconf puts main.cf values back in a target.
func (t *applyTarget) restorePostconf(ctx context.Context, set, unset []string) error {
	var failed []string
	if len(set) > 0 {
		if _, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-e"}, set...))); err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(unset) > 0 {
		if _, err := runApplyCommand(ctx, t.execArgv(append([]string{"postconf", "-X"}, unset...))); err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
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
		b.existed, b.content, b.mode, b.owner = true, data, info.Mode().Perm(), ownerOf(info)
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
	return containerFile{existed: true, content: content, mode: header.FileInfo().Mode().Perm(), owner: &fileOwner{uid: header.Uid, gid: header.Gid}}, nil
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
func (tx *applyTx) restartWhere(changed func(container string, had containerFile) bool) {
	b := tx.backups[len(tx.backups)-1]
	for _, t := range tx.targets {
		if t.container != "" && t.running && changed(t.container, b.inContainer[t.container]) {
			t.restart = true
		}
	}
}

// rollback restores every changed file and main.cf value. It runs on its own
// timeout, as the apply's context may be what ran out, with the time the apply
// gives each target to take the files. It returns a note for the status
// message, and keeps in left what it could not put back.
func (tx *applyTx) rollback() string {
	ctx, cancel := context.WithTimeout(context.Background(), applyTargetTimeout*time.Duration(max(1, len(tx.targets))))
	defer cancel()
	var failed []string
	for i := len(tx.backups) - 1; i >= 0; i-- {
		if err := tx.restore(ctx, tx.backups[i]); err != nil {
			tx.notBack()
			failed = append(failed, fmt.Sprintf("%s (%v)", tx.backups[i].target, err))
		}
	}
	changed := len(tx.backups) > 0
	for _, t := range tx.targets {
		mainCf := "main.cf"
		if t != tx.targets[0] {
			mainCf += " in " + t.name
		}
		if err := t.restorePostconf(ctx, t.postconf, t.postconfX); err != nil {
			t.restoreFailed = true
			failed = append(failed, fmt.Sprintf("%s (%v)", mainCf, err))
			left := tx.notBack()
			left.Postconf = append(left.Postconf, unrestoredPostconf{Target: t.name, ContainerID: t.id, Set: t.postconf, Unset: t.postconfX})
		}
		changed = changed || len(t.postconf) > 0 || len(t.postconfX) > 0
	}
	if tx.reloaded {
		tx.notBack()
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
	// Recorded at once: an agent killed later in the rollback must not remove it.
	restored := func(place string) {
		if slices.Contains(b.kept, place) && !slices.Contains(tx.kept[b.name], place) {
			tx.keep(b.name, append(slices.Clone(tx.kept[b.name]), place))
		}
	}
	if err := restoreHostFile(b.target, b.existed, b.content, b.mode, b.owner); err != nil {
		failed = append(failed, err.Error())
		left := tx.notBack()
		left.Files = append(left.Files, unrestoredFile{Path: b.target, Existed: b.existed, Content: b.content, Mode: b.mode, Owner: keptOwner(b.owner)})
	} else {
		restored("")
	}
	for _, t := range tx.targets {
		if b.dest == "" || t.container == "" {
			continue
		}
		file := b.inContainer[t.container]
		if err := t.restoreFile(ctx, b.dest, file); err != nil {
			t.restoreFailed = true
			left := tx.notBack()
			left.Files = append(left.Files, unrestoredFile{Path: b.dest, Container: t.container, ContainerID: t.id,
				Existed: file.existed, Content: file.content, Mode: file.mode, Owner: keptOwner(file.owner)})
			failed = append(failed, fmt.Sprintf("%s: %v", t.container, err))
		} else {
			restored(t.container)
		}
	}
	if len(failed) > 0 {
		return errors.New(strings.Join(failed, "; "))
	}
	return nil
}

// restoreHostFile puts a file back on the agent's filesystem, with its owner,
// group and mode.
func restoreHostFile(path string, existed bool, content []byte, mode os.FileMode, owner *fileOwner) error {
	if !existed {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return replaceFile(path, content, mode, owner)
}

// restoreFile puts a file back in the target's container.
func (t *applyTarget) restoreFile(ctx context.Context, dest string, file containerFile) error {
	var err error
	if file.existed {
		var owner *fileOwner
		if isPrivateKeyFile(dest) {
			owner = t.ownerIn(file)
		}
		err = writeContainerFile(ctx, t.cli, t.container, dest, file, owner)
	} else {
		err = removeInContainer(ctx, t.cli, t.container, dest)
	}
	if err != nil {
		// What failed may be the change itself, which then never got there.
		now, readErr := readContainerFile(ctx, t.cli, t.container, dest)
		if readErr == nil && now.existed == file.existed && now.mode == file.mode && bytes.Equal(now.content, file.content) {
			return nil
		}
	}
	return err
}

// ownerIn is who a key that was in the container is given to when it is written
// there again: Robin's user, or whoever it belonged to. Podman's cp gives a
// copy to the container's user.
func (t *applyTarget) ownerIn(file containerFile) *fileOwner {
	if t.keyOwner != nil {
		return t.keyOwner
	}
	if filepath.Base(t.cli) == "podman" {
		return nil
	}
	return file.owner
}

// writeContainerFile puts a file's earlier content and mode back in a
// container, for owner when not nil and not root.
func writeContainerFile(ctx context.Context, cli, container, dest string, file containerFile, owner *fileOwner) error {
	// The copy may be a key given a readable mode, so only the agent can enter
	// its directory.
	dir, err := os.MkdirTemp("", "robin-agent-restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	staged, err := os.CreateTemp(dir, "")
	if err != nil {
		return err
	}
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
