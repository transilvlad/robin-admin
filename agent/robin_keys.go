package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

// Robin signs mail with the DKIM keys under its config directory, so each key
// file must be readable by the user Robin runs as, and by no one else but
// root. An apply that cannot tell who that is fails instead of writing a key
// Robin may not read: Robin Admin then holds back the key's promotion, and
// the key that signs now keeps signing.

// robinKeyOwnerEnv names who owns Robin's key files when the agent cannot
// tell: a user or uid, optionally with :group or :gid. A per-service value,
// ROBIN_AGENT_ROBIN_KEY_OWNER_<SERVICE_ID>, comes before it. For a container
// it must be numeric: names in a container are not the host's.
const robinKeyOwnerEnv = "ROBIN_AGENT_ROBIN_KEY_OWNER"

// fileOwner is who a key file is given to.
type fileOwner struct {
	uid, gid int
	label    string // for messages
}

func (o fileOwner) isRoot() bool { return o.uid == 0 }

// Tests replace these.
var (
	chownFile   = os.Chown
	lookupUser  = user.Lookup
	lookupGroup = user.LookupGroup
	// runOwnerQuery runs systemctl show on the agent's host.
	runOwnerQuery = func(ctx context.Context, argv []string) ([]byte, error) {
		if _, err := exec.LookPath(argv[0]); err != nil {
			return nil, errToolMissing{tool: argv[0]}
		}
		return captureProcess(ctx, argv, false)
	}
)

// isRobinKeyFile reports whether a managed file of a service is a Robin DKIM key.
func isRobinKeyFile(serviceType, rel string) bool {
	return serviceType == "robin" && isPrivateKeyFile(rel)
}

func robinKeyOwnerOverride(serviceID string) string {
	if spec := strings.TrimSpace(os.Getenv(robinKeyOwnerEnv + "_" + envKey(serviceID))); spec != "" {
		return spec
	}
	return strings.TrimSpace(os.Getenv(robinKeyOwnerEnv))
}

// parseOwner reads "user", "user:group", "uid" or "uid:gid". Names are looked
// up on this host unless numericOnly. With no group, a named user's primary
// group is used, and a uid's is taken to be 0: the file is 0600, so only the
// owner matters.
func parseOwner(spec string, numericOnly bool) (fileOwner, error) {
	name, group, hasGroup := strings.Cut(strings.TrimSpace(spec), ":")
	if name == "" {
		return fileOwner{}, fmt.Errorf("no user in %q", spec)
	}
	owner := fileOwner{label: spec}
	if uid, err := strconv.Atoi(name); err == nil && uid >= 0 {
		owner.uid = uid
	} else if name == "root" {
		owner.uid = 0
	} else if numericOnly {
		return fileOwner{}, fmt.Errorf("user %q is a name; a container's users are not this host's, so give its numeric uid", name)
	} else {
		found, err := lookupUser(name)
		if err != nil {
			return fileOwner{}, fmt.Errorf("user %q: %v", name, err)
		}
		owner.uid, _ = strconv.Atoi(found.Uid)
		owner.gid, _ = strconv.Atoi(found.Gid)
	}
	if !hasGroup || group == "" {
		return owner, nil
	}
	if gid, err := strconv.Atoi(group); err == nil && gid >= 0 {
		owner.gid = gid
	} else if group == "root" {
		owner.gid = 0
	} else if numericOnly {
		return fileOwner{}, fmt.Errorf("group %q is a name; give the container's numeric gid", group)
	} else {
		found, err := lookupGroup(group)
		if err != nil {
			return fileOwner{}, fmt.Errorf("group %q: %v", group, err)
		}
		owner.gid, _ = strconv.Atoi(found.Gid)
	}
	return owner, nil
}

// hostRobinKeyOwner is who Robin runs as on this host: the User= and Group=
// of its systemd unit (the unit Robin's logs are read from), root when the
// unit names none.
func hostRobinKeyOwner(ctx context.Context, serviceID string) (fileOwner, error) {
	if spec := robinKeyOwnerOverride(serviceID); spec != "" {
		owner, err := parseOwner(spec, false)
		if err != nil {
			return fileOwner{}, fmt.Errorf("%s: %v", robinKeyOwnerEnv, err)
		}
		return owner, nil
	}
	unit := "robin"
	if src, ok := resolveLogSource("robin", serviceID); ok && src.unit != "" {
		unit = src.unit
	}
	out, err := runOwnerQuery(ctx, []string{"systemctl", "show", "--property=LoadState,User,Group", unit})
	if err != nil {
		return fileOwner{}, fmt.Errorf("cannot tell which user Robin runs as to give it its DKIM keys (systemctl show %s: %v); set %s", unit, err, robinKeyOwnerEnv)
	}
	props := map[string]string{}
	for _, line := range strings.Split(string(out), "\n") {
		if key, value, ok := strings.Cut(strings.TrimSpace(line), "="); ok {
			props[key] = value
		}
	}
	if props["LoadState"] != "loaded" {
		return fileOwner{}, fmt.Errorf("cannot tell which user Robin runs as to give it its DKIM keys: systemd unit %s is not loaded; set %s, or ROBIN_AGENT_ROBIN_LOG_UNIT to Robin's unit", unit, robinKeyOwnerEnv)
	}
	spec := props["User"]
	if spec == "" {
		spec = "root"
	}
	if props["Group"] != "" {
		spec += ":" + props["Group"]
	}
	owner, err := parseOwner(spec, false)
	if err != nil {
		return fileOwner{}, fmt.Errorf("unit %s runs Robin as %s: %v", unit, spec, err)
	}
	return owner, nil
}

// containerRobinKeyOwner is who Robin runs as in a Docker container: the
// container's configured user, root when it names none.
func containerRobinKeyOwner(ctx context.Context, cli, container, serviceID string) (fileOwner, error) {
	spec := robinKeyOwnerOverride(serviceID)
	source := robinKeyOwnerEnv
	if spec == "" {
		out, err := runContainerCommand(ctx, []string{cli, "inspect", "--type", "container", "--format", "{{.Config.User}}", container})
		if err != nil {
			return fileOwner{}, fmt.Errorf("cannot tell which user Robin runs as in %s (%v: %s)", container, err, strings.TrimSpace(truncate(out, 200)))
		}
		spec = strings.TrimSpace(string(out))
		source = "container " + container
		if spec == "" {
			spec = "root"
		}
	}
	owner, err := parseOwner(spec, true)
	if err != nil {
		return fileOwner{}, fmt.Errorf("%s: %v; set %s", source, err, robinKeyOwnerEnv)
	}
	return owner, nil
}

// placeRobinKeyOnHost gives Robin's user a key file the agent wrote where
// Robin reads it, and no one else.
func placeRobinKeyOnHost(target string, owner fileOwner) error {
	if err := chownFile(target, owner.uid, owner.gid); err != nil {
		return fmt.Errorf("giving %s to %s: %v", filepath.Base(target), owner.label, err)
	}
	return os.Chmod(target, 0o600)
}

// copyRobinKeyIn copies a 0600 key file into a container for the user Robin
// runs as. Podman's cp gives a copy to the container's user; Docker's gives
// it to root unless -a carries over the source's owner.
func copyRobinKeyIn(ctx context.Context, t *applyTarget, source, destPath, serviceID string) error {
	dest := t.container + ":" + destPath
	if filepath.Base(t.cli) == "podman" {
		if _, err := runContainerCommand(ctx, []string{t.cli, "cp", source, dest}); err != nil {
			return fmt.Errorf("%s cp %s failed: %v", t.cli, dest, err)
		}
		return nil
	}
	if t.keyOwner == nil {
		owner, err := containerRobinKeyOwner(ctx, t.cli, t.container, serviceID)
		if err != nil {
			return err
		}
		t.keyOwner = &owner
	}
	argv := []string{t.cli, "cp", source, dest}
	if !t.keyOwner.isRoot() {
		if err := chownFile(source, t.keyOwner.uid, t.keyOwner.gid); err != nil {
			return fmt.Errorf("giving %s to %s: %v", filepath.Base(source), t.keyOwner.label, err)
		}
		argv = []string{t.cli, "cp", "-a", source, dest}
	}
	if _, err := runContainerCommand(ctx, argv); err != nil {
		return fmt.Errorf("%s cp %s failed: %v", t.cli, dest, err)
	}
	return nil
}
