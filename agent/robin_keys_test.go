package main

import (
	"context"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// chownCall is one ownership change the agent made.
type chownCall struct {
	path     string
	uid, gid int
}

// fakeOwnership records chown calls and answers systemctl show with unitShow.
func fakeOwnership(t *testing.T, unitShow string, showErr error) *[]chownCall {
	t.Helper()
	var calls []chownCall
	previousChown, previousQuery, previousUser, previousGroup := chownFile, runOwnerQuery, lookupUser, lookupGroup
	chownFile = func(path string, uid, gid int) error {
		calls = append(calls, chownCall{path: filepath.ToSlash(path), uid: uid, gid: gid})
		return nil
	}
	runOwnerQuery = func(_ context.Context, argv []string) ([]byte, error) {
		if strings.Join(argv[:3], " ") != "systemctl show --property=LoadState,User,Group" {
			t.Fatalf("unexpected owner query %q", argv)
		}
		return []byte(unitShow), showErr
	}
	lookupUser = func(name string) (*user.User, error) {
		if name == "robin" {
			return &user.User{Username: "robin", Uid: "998", Gid: "997"}, nil
		}
		return nil, user.UnknownUserError(name)
	}
	lookupGroup = func(name string) (*user.Group, error) {
		if name == "mail" {
			return &user.Group{Name: "mail", Gid: "8"}, nil
		}
		return nil, user.UnknownGroupError(name)
	}
	t.Cleanup(func() {
		chownFile, runOwnerQuery, lookupUser, lookupGroup = previousChown, previousQuery, previousUser, previousGroup
	})
	return &calls
}

func robinKeyFiles() map[string]string {
	return map[string]string{
		"rspamd.json5":                   "{dkimSigning: {enabled: true}}",
		"dkim/example.test.s1.key":       "ACTIVE-PEM",
		"dkim/example.test.20261218.key": "STAGED-PEM",
	}
}

func assertPrivate(t *testing.T, path string) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// Windows has no group or other bits to clear.
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("%s has mode %v; want 0600", path, info.Mode().Perm())
	}
}

func TestRobinKeysOnTheHostGoToTheUserRobinsUnitRunsAs(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	calls := fakeOwnership(t, "LoadState=loaded\nUser=robin\nGroup=\n", nil)
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"})
	if result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	keyDir := filepath.Join(root, "usr", "local", "robin", "cfg", "dkim")
	for _, name := range []string{"example.test.s1.key", "example.test.20261218.key"} {
		assertPrivate(t, filepath.Join(keyDir, name))
	}
	// Both keys to Robin's user and primary group; nothing else changes owner.
	if len(*calls) != 2 {
		t.Fatalf("chown calls = %+v; want the two keys", *calls)
	}
	for _, call := range *calls {
		if !strings.Contains(call.path, "/usr/local/robin/cfg/dkim/") || call.uid != 998 || call.gid != 997 {
			t.Fatalf("chown %+v; want each key given to robin (998:997)", call)
		}
	}
	if content, _ := os.ReadFile(filepath.Join(root, "usr", "local", "robin", "cfg", "rspamd.json5")); string(content) == "" {
		t.Fatal("Robin's config was not written")
	}
}

func TestRobinKeysGoToTheUnitNamedForRobinsLogsAndToItsGroup(t *testing.T) {
	t.Setenv("ROBIN_AGENT_ROBIN_LOG_UNIT", "robin-mta")
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	var asked []string
	calls := fakeOwnership(t, "", nil)
	runOwnerQuery = func(_ context.Context, argv []string) ([]byte, error) {
		asked = append(asked, argv[len(argv)-1])
		return []byte("LoadState=loaded\nUser=robin\nGroup=mail\n"), nil
	}
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	if strings.Join(asked, ",") != "robin-mta" {
		t.Fatalf("asked systemd about %q; want robin-mta once", asked)
	}
	if (*calls)[0].uid != 998 || (*calls)[0].gid != 8 {
		t.Fatalf("chown %+v; want robin:mail", (*calls)[0])
	}
}

func TestRobinKeysAreNotWrittenWhenTheAgentCannotTellWhoRobinRunsAs(t *testing.T) {
	root := t.TempDir()
	keyDir := filepath.Join(root, "usr", "local", "robin", "cfg", "dkim")
	if err := os.MkdirAll(keyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(keyDir, "example.test.s1.key"), []byte("ACTIVE-PEM"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	fakeOwnership(t, "LoadState=not-found\nUser=\nGroup=\n", nil)
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"})
	if result.status != "failed" || !strings.Contains(result.message, "not loaded") || !strings.Contains(result.message, robinKeyOwnerEnv) {
		t.Fatalf("applyService = %+v; want a failure naming %s", result, robinKeyOwnerEnv)
	}
	// The key Robin signs with now is left as it was, and the new one is not left behind.
	if content, err := os.ReadFile(filepath.Join(keyDir, "example.test.s1.key")); err != nil || string(content) != "ACTIVE-PEM" {
		t.Fatalf("active key = %q, %v; want it untouched", content, err)
	}
	if _, err := os.Stat(filepath.Join(keyDir, "example.test.20261218.key")); !os.IsNotExist(err) {
		t.Fatalf("staged key left behind: %v", err)
	}
}

func TestRobinKeyOwnerCanBeGivenWhenThereIsNoUnit(t *testing.T) {
	t.Setenv(robinKeyOwnerEnv+"_ROBIN_1", "1234:5678")
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	calls := fakeOwnership(t, "", errors.New("systemctl is not installed here"))
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	if len(*calls) != 2 || (*calls)[0].uid != 1234 || (*calls)[0].gid != 5678 {
		t.Fatalf("chown calls = %+v; want 1234:5678", *calls)
	}
}

func TestRobinKeysGoIntoARootContainerAsRootsOnly(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	host := fakeContainers(t, map[string]string{"suite-robin": "running"})
	calls := fakeOwnership(t, "", errors.New("not used"))
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{"robin-1": "docker exec suite-robin"}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	if host.files["suite-robin:/usr/local/robin/cfg/dkim/example.test.20261218.key"] != "STAGED-PEM" {
		t.Fatalf("container files = %v; want the staged key copied in", host.files)
	}
	if len(*calls) != 0 || strings.Contains(strings.Join(host.ran, "\n"), "cp -a") {
		t.Fatalf("chown %+v, ran %q; want plain copies of 0600 files for root", *calls, host.ran)
	}
	// The agent's own copy is not left readable by others either.
	assertPrivate(t, filepath.Join(root, "usr", "local", "robin", "cfg", "dkim", "example.test.s1.key"))
}

func TestRobinKeysGoIntoAContainerForTheUserItRunsAs(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	host := fakeContainers(t, map[string]string{"suite-robin": "running"})
	host.users["suite-robin"] = "1000:1001"
	calls := fakeOwnership(t, "", errors.New("not used"))
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{"robin-1": "docker exec suite-robin"}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	ran := strings.Join(host.ran, "\n")
	if !strings.Contains(ran, "cp -a suite-robin:/usr/local/robin/cfg/dkim/example.test.s1.key ACTIVE-PEM") ||
		!strings.Contains(ran, "cp suite-robin:/usr/local/robin/cfg/rspamd.json5") {
		t.Fatalf("ran:\n%s\nwant keys copied with their owner and other files as before", ran)
	}
	if len(*calls) != 2 || (*calls)[0].uid != 1000 || (*calls)[0].gid != 1001 {
		t.Fatalf("chown calls = %+v; want 1000:1001 for each key", *calls)
	}
}

func TestRobinKeysAreNotCopiedForAContainerUserGivenByName(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	host := fakeContainers(t, map[string]string{"suite-robin": "running"})
	host.users["suite-robin"] = "robin"
	fakeOwnership(t, "", errors.New("not used"))
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{"robin-1": "docker exec suite-robin"}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"})
	if result.status != "failed" || !strings.Contains(result.message, "numeric uid") {
		t.Fatalf("applyService = %+v; want a failure asking for the numeric uid", result)
	}
	for name := range host.files {
		if strings.Contains(name, "dkim/") {
			t.Fatalf("a key was left in the container: %s", name)
		}
	}
}

func TestRobinKeysStagedByAnApplyOnlyAgentAreReportedAsStagedOnly(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "robin-1", "robin", robinKeyFiles())
	calls := fakeOwnership(t, "", errors.New("not used"))
	c := config{adminURL: srv.URL, managedRoot: root, applyOnly: true, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "robin-1", ServiceType: "robin"})
	if result.status != "succeeded" || !result.stagedOnly || len(*calls) != 0 {
		t.Fatalf("applyService = %+v, chown %+v; want staged only, owned by the agent", result, *calls)
	}
	if statusMetadata(result)["stagedOnly"] != true {
		t.Fatalf("metadata = %v; want stagedOnly reported", statusMetadata(result))
	}
	if _, ok := statusMetadata(applyResult{status: "succeeded"})["stagedOnly"]; ok {
		t.Fatal("a full apply was reported as staged only")
	}
}

func TestRspamdKeysKeepTheirGroupHandling(t *testing.T) {
	if !isRobinKeyFile("robin", "dkim/a.b.key") || isRobinKeyFile("rspamd", "dkim/a.b.key") || isRobinKeyFile("robin", "rspamd.json5") {
		t.Fatal("isRobinKeyFile picks the wrong files")
	}
}

func TestARestoredRobinKeyGoesBackToTheUserItsContainerRunsAs(t *testing.T) {
	host := fakeContainers(t, map[string]string{"suite-robin": "running"})
	calls := fakeOwnership(t, "", errors.New("not used"))
	target := &applyTarget{name: "suite-robin", cli: "docker", container: "suite-robin", running: true, keyOwner: &fileOwner{uid: 1000, gid: 1001}}
	tx := &applyTx{targets: []*applyTarget{target}}
	backup := fileBackup{
		target:      filepath.Join(t.TempDir(), "example.test.s1.key"),
		dest:        "/usr/local/robin/cfg/dkim/example.test.s1.key",
		inContainer: map[string]containerFile{"suite-robin": {existed: true, content: []byte("ACTIVE-PEM"), mode: 0o600}},
	}

	if err := tx.restore(context.Background(), backup); err != nil {
		t.Fatal(err)
	}
	if ran := strings.Join(host.ran, "\n"); !strings.Contains(ran, "cp -a suite-robin:/usr/local/robin/cfg/dkim/example.test.s1.key ACTIVE-PEM") {
		t.Fatalf("ran:\n%s\nwant the key copied back with its owner", ran)
	}
	if len(*calls) != 1 || (*calls)[0].uid != 1000 {
		t.Fatalf("chown calls = %+v; want the restored key given to 1000", *calls)
	}
}
