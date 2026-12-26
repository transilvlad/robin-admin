package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// rollbackFixture is an agent on a fake container host whose Robin Admin serves
// each service the config named in wants. A config is refused by the service's
// check when any of its files says "bad", and docker cp and rm into a container
// listed in stuck fail once the check has refused one.
type rollbackFixture struct {
	t       *testing.T
	host    *containerHost
	client  *http.Client
	c       config
	s       state
	wants   map[string]string
	stuck   map[string]bool
	broken  bool // the check refused a config, and stuck is in force
	steps   []string
	reports []string
}

var rollbackConfigs = map[string]map[string]string{
	"A":     {"logging.inc": "level = A;"},
	"B":     {"logging.inc": "level = bad;", "extra.conf": "extra = bad;"},
	"fixed": {"logging.inc": "level = fixed;"},
	"more":  {"logging.inc": "level = more;", "extra.conf": "extra = more;"},
}

func newRollbackFixture(t *testing.T) *rollbackFixture {
	t.Helper()
	f := &rollbackFixture{t: t, wants: map[string]string{"rs1": "A", "rs2": "A"}, stuck: map[string]bool{}}
	f.host = fakeContainers(t, map[string]string{"test-rspamd-1": "running", "test-rspamd-2": "running"})
	container := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if f.broken {
			for name := range f.stuck {
				if (argv[1] == "cp" && strings.HasPrefix(argv[len(argv)-1], name+":")) || (argv[1] == "exec" && argv[2] == name) {
					return []byte("no space left on device"), errors.New("exit status 1")
				}
			}
		}
		return container(ctx, argv)
	}
	step := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		f.steps = append(f.steps, strings.Join(argv[2:], " "))
		if argv[len(argv)-1] == "configtest" {
			for path, content := range f.host.files {
				if strings.HasPrefix(path, argv[2]+":") && strings.Contains(content, "bad") {
					f.broken = true
					return []byte("syntax error"), errors.New("exit status 1")
				}
			}
		}
		return nil, nil
	}
	t.Cleanup(func() { runContainerCommand, runApplyCommand = container, step })

	servers := map[string]*httptest.Server{}
	for name, files := range rollbackConfigs {
		for _, id := range []string{"rs1", "rs2"} {
			servers[id+name] = manifestServerWithSha(t, id, "rspamd", "sha-"+name, files)
		}
	}
	admin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/fleet/agent/services/"), "/")[0]
		if strings.HasSuffix(r.URL.Path, "/status") {
			f.reports = append(f.reports, id+" "+reportedStatus(r))
			return
		}
		http.Redirect(w, r, servers[id+f.wants[id]].URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(admin.Close)
	f.client = admin.Client()
	f.c = config{adminURL: admin.URL, managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json"),
		execPrefix: map[string]string{"rs1": "docker exec test-rspamd-1", "rs2": "docker exec test-rspamd-2"}}
	f.s = state{AgentID: "a1", Credential: "cred"}
	return f
}

// cycle runs one sync and returns what it reported.
func (f *rollbackFixture) cycle(services ...string) string {
	f.t.Helper()
	f.reports, f.steps = nil, nil
	var owned []ownedService
	for _, id := range services {
		owned = append(owned, ownedService{ServiceID: id, ServiceType: "rspamd", CollectConfig: true})
	}
	syncConfig(context.Background(), f.client, f.c, &f.s, owned)
	// A success is never reported for a config the container does not hold, all of it and nothing else.
	for _, report := range f.reports {
		id, status, _ := strings.Cut(report, " ")
		if status == "succeeded" {
			f.holds(id, f.wants[id])
		}
	}
	return strings.Join(f.reports, ", ")
}

func reportedStatus(r *http.Request) string {
	var body struct{ ApplyStatus string }
	_ = json.NewDecoder(r.Body).Decode(&body)
	return body.ApplyStatus
}

func (f *rollbackFixture) holds(id, name string) {
	f.t.Helper()
	container := "test-rspamd-" + strings.TrimPrefix(id, "rs")
	held := map[string]string{}
	for path, content := range f.host.files {
		if rest, ok := strings.CutPrefix(path, container+":/etc/rspamd/local.d/"); ok {
			held[rest] = content
		}
	}
	want := rollbackConfigs[name]
	if len(held) != len(want) {
		f.t.Fatalf("%s holds %v; want config %s", container, held, name)
	}
	for file, content := range want {
		if held[file] != content {
			f.t.Fatalf("%s holds %v; want config %s", container, held, name)
		}
	}
}

func (f *rollbackFixture) expect(got, want string) {
	f.t.Helper()
	if got != want {
		f.t.Fatalf("reported %q; want %q", got, want)
	}
}

func (f *rollbackFixture) failWithRollback(id string) {
	f.t.Helper()
	f.wants[id] = "B"
	f.stuck["test-rspamd-"+strings.TrimPrefix(id, "rs")] = true
	f.expect(f.cycle(id), id+" failed")
}

func TestAWithdrawnConfigThatIsStillInPlaceIsReplacedBeforeTheOldOneCounts(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.failWithRollback("rs1")

	// Withdrawn while the container still takes no files: not a success.
	f.wants["rs1"] = "A"
	f.expect(f.cycle("rs1"), "rs1 failed")
	f.stuck = map[string]bool{}
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.holds("rs1", "A")
	if !slices.Contains(f.steps, "test-rspamd-1 rspamadm control reload") {
		t.Fatalf("steps %q; want the config loaded again", f.steps)
	}
	if len(f.s.Unrestored) != 0 {
		t.Fatalf("still to put back: %+v", f.s.Unrestored["rs1"])
	}
	f.expect(f.cycle("rs1"), "")
}

func TestTheSameConfigFailingAgainAfterAFailedRollback(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.failWithRollback("rs1")
	f.expect(f.cycle("rs1"), "rs1 failed") // still stuck
	f.stuck = map[string]bool{}
	// What goes back now is A, not the B that was there when it was tried again.
	f.expect(f.cycle("rs1"), "rs1 failed")
	f.holds("rs1", "A")
	f.wants["rs1"] = "A"
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.expect(f.cycle("rs1"), "")

	f.failWithRollback("rs1")
	f.stuck = map[string]bool{}
	f.wants["rs1"] = "fixed"
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.holds("rs1", "fixed")
}

func TestAFailedRollbackIsFinishedAfterARestartOfTheAgent(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.failWithRollback("rs1")
	f.stuck = map[string]bool{}
	f.wants["rs1"] = "A"
	saved, ok := loadState(f.c.statePath)
	if !ok {
		t.Fatal("no state saved")
	}
	f.s = saved
	assertPrivate(t, f.c.statePath)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.holds("rs1", "A")
}

// killedAt runs work until the agent is killed in it, and returns the state
// the next agent finds on disk.
func killedAt(t *testing.T, statePath string, work func()) state {
	t.Helper()
	killed := false
	func() {
		defer func() { killed = recover() == "killed" }()
		work()
	}()
	if !killed {
		t.Fatal("the agent was not killed")
	}
	saved, ok := loadState(statePath)
	if !ok {
		t.Fatal("no state saved")
	}
	return saved
}

func TestAnAgentKilledInTheMiddleOfAnApplyAppliesTheWantedConfigInFull(t *testing.T) {
	for _, step := range []string{"copy", "check", "reload"} {
		t.Run(step, func(t *testing.T) {
			f := newRollbackFixture(t)
			f.expect(f.cycle("rs1", "rs2"), "rs1 succeeded, rs2 succeeded")
			if step == "reload" {
				// Only a config the check accepts gets that far.
				f.wants["rs1"] = "more"
			} else {
				f.wants["rs1"] = "B"
			}
			container, command := runContainerCommand, runApplyCommand
			copied := 0
			runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
				if step == "copy" && argv[1] == "cp" && argv[len(argv)-1] != "-" && !strings.HasSuffix(argv[2], "/.") {
					if copied++; copied == 2 {
						panic("killed")
					}
				}
				return container(ctx, argv)
			}
			runApplyCommand = func(ctx context.Context, argv []string) ([]byte, error) {
				if last := argv[len(argv)-1]; (step == "check" && last == "configtest") || (step == "reload" && last == "reload") {
					panic("killed")
				}
				return command(ctx, argv)
			}
			f.s = killedAt(t, f.c.statePath, func() { f.cycle("rs1") })
			runContainerCommand, runApplyCommand = container, command
			assertPrivate(t, f.c.statePath)
			if data, err := os.ReadFile(f.c.statePath); err != nil || strings.Contains(string(data), "level") || len(f.s.Unrestored["rs1"].Files) != 0 {
				t.Fatalf("state %s (%v); want no file contents in it", data, err)
			}

			// Withdrawn meanwhile: the config applied before does not count as in place.
			f.wants["rs1"] = "A"
			f.expect(f.cycle("rs1", "rs2"), "rs1 succeeded")
			f.holds("rs1", "A")
			f.holds("rs2", "A")
			if !slices.Contains(f.steps, "test-rspamd-1 rspamadm control reload") {
				t.Fatalf("steps %q; want the config loaded again", f.steps)
			}
			f.s, _ = loadState(f.c.statePath)
			if len(f.s.Unrestored) != 0 || f.s.LastApplied["rs1"] != "sha-A" {
				t.Fatalf("state after = %+v", f.s)
			}
			f.expect(f.cycle("rs1", "rs2"), "")
		})
	}
}

func TestARefusedConfigThatIsAllPutBackLeavesTheSavedStateAsItWas(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.wants["rs1"] = "B"
	f.expect(f.cycle("rs1"), "rs1 failed")
	f.holds("rs1", "A")
	saved, _ := loadState(f.c.statePath)
	if saved.LastApplied["rs1"] != "sha-A" || len(saved.Unrestored) != 0 || !slices.Equal(saved.AppliedFiles["rs1"], []string{"logging.inc"}) {
		t.Fatalf("saved state = %+v; want A in place", saved)
	}
}

func TestAnAgentKilledBeforeItOverwroteAFileKeepsIt(t *testing.T) {
	const name = "dkim/example.test.s1.key"
	c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json")}
	key := filepath.Join(c.managedRoot, applyRecipes["rspamd"].targetDir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(key), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(key, []byte("BY HAND"), 0o644); err != nil {
		t.Fatal(err)
	}
	group, command := lookupGroup, runApplyCommand
	t.Cleanup(func() { lookupGroup, runApplyCommand = group, command })
	noGroup := func(string) (*user.Group, error) { return nil, errors.New("no such group") }
	noCommand := func(context.Context, []string) ([]byte, error) { return nil, nil }
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha string, files map[string]string) {
		srv := manifestServerWithSha(t, "rs1", "rspamd", sha, files)
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "rs1", ServiceType: "rspamd", CollectConfig: true}})
	}

	// Killed as it is about to write the key.
	lookupGroup = func(string) (*user.Group, error) { panic("killed") }
	runApplyCommand = noCommand
	s = killedAt(t, c.statePath, func() { apply("sha-B", map[string]string{name: "NEW"}) })
	lookupGroup = noGroup
	apply("sha-A", map[string]string{"logging.inc": "level = A;"})
	if content, err := os.ReadFile(key); err != nil || string(content) != "BY HAND" {
		t.Fatalf("key = %q, %v; want it left alone", content, err)
	}

	// Killed once it was written: the file is the agent's, and goes with its config.
	runApplyCommand = func(context.Context, []string) ([]byte, error) { panic("killed") }
	s = killedAt(t, c.statePath, func() { apply("sha-B", map[string]string{name: "NEW"}) })
	runApplyCommand = noCommand
	apply("sha-A", map[string]string{"logging.inc": "level = A;"})
	if _, err := os.Stat(key); !os.IsNotExist(err) || s.LastApplied["rs1"] != "sha-A" {
		t.Fatalf("key: %v, state %+v; want the key removed and A applied", err, s)
	}
}

func TestAnAgentKilledWhileAContainerRunsOnAFailedConfigRestartsIt(t *testing.T) {
	host := fakeContainers(t, map[string]string{"suite-clamav": "running"})
	comesBack := true
	starts := 0
	clamdAnswers(t, host, func(_ string, restarts, _ int) bool {
		if comesBack {
			starts = restarts
		}
		return restarts == starts
	})
	shortRestartTimeout(t)
	c := clamavReplicaConfig("", t.TempDir())
	c.execReplicas = nil
	c.statePath = filepath.Join(t.TempDir(), "state.json")
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha, conf string) {
		srv := manifestServerWithSha(t, "cl1", "clamav", sha, map[string]string{"clamd.conf": conf})
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "cl1", ServiceType: "clamav", CollectConfig: true}})
	}
	apply("sha-A", "MaxThreads 4")

	// B does not come up, A's file goes back, and the agent is killed before
	// clamd is started on it.
	comesBack = false
	container := runContainerCommand
	restarts := 0
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[1] == "restart" {
			if restarts++; restarts == 2 {
				panic("killed")
			}
		}
		return container(ctx, argv)
	}
	s = killedAt(t, c.statePath, func() { apply("sha-B", "MaxThreads 5") })
	runContainerCommand = container
	if host.files["suite-clamav:/etc/clamav/clamd.conf"] != "MaxThreads 4" {
		t.Fatalf("files %v; want A put back", host.files)
	}

	comesBack = true
	ran := len(host.ran)
	apply("sha-A", "MaxThreads 4")
	if s.LastApplied["cl1"] != "sha-A" || !slices.Contains(host.ran[ran:], "restart suite-clamav") {
		t.Fatalf("applied %q, ran %q; want a restart", s.LastApplied["cl1"], host.ran[ran:])
	}
}

// killedRspamd is an agent that applies configs to an Rspamd in containers and
// can be killed right before a container command.
type killedRspamd struct {
	t    *testing.T
	host *containerHost
	c    config
	s    state
}

func newKilledRspamd(t *testing.T, containers ...string) *killedRspamd {
	t.Helper()
	states := map[string]string{}
	for _, name := range containers {
		states[name] = "running"
	}
	f := &killedRspamd{t: t, host: fakeContainers(t, states), s: state{AgentID: "a1", Credential: "cred"}}
	fakeCommands(t, "", "")
	f.c = config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json"),
		execPrefix: map[string]string{"rs1": "docker exec " + containers[0]}, execReplicas: map[string][]string{}}
	for _, name := range containers[1:] {
		f.c.execReplicas["rs1"] = append(f.c.execReplicas["rs1"], "docker exec "+name)
	}
	return f
}

func (f *killedRspamd) apply(sha string, files map[string]string) {
	srv := manifestServerWithSha(f.t, "rs1", "rspamd", sha, files)
	f.c.adminURL = srv.URL
	syncConfig(context.Background(), srv.Client(), f.c, &f.s, []ownedService{{ServiceID: "rs1", ServiceType: "rspamd", CollectConfig: true}})
}

// killed applies a config until a container command matches, and goes on with
// the state left on disk.
func (f *killedRspamd) killed(at func(argv []string) bool, sha string, files map[string]string) {
	f.t.Helper()
	container := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if at(argv) {
			panic("killed")
		}
		return container(ctx, argv)
	}
	defer func() { runContainerCommand = container }()
	f.s = killedAt(f.t, f.c.statePath, func() { f.apply(sha, files) })
}

func copiesInto(container string) func([]string) bool {
	return func(argv []string) bool {
		return argv[1] == "cp" && strings.HasPrefix(argv[len(argv)-1], container+":") && !strings.HasSuffix(argv[len(argv)-2], "/.")
	}
}

func removesIn(container string) func([]string) bool {
	return func(argv []string) bool {
		return argv[1] == "exec" && argv[2] == container && slices.Contains(argv, "rm")
	}
}

func (f *killedRspamd) expectFile(container, name, want string) {
	f.t.Helper()
	if got, ok := f.host.files[container+":/etc/rspamd/local.d/"+name]; got != want || ok != (want != "") {
		f.t.Fatalf("%s in %s = %q (there: %v); want %q", name, container, got, ok, want)
	}
}

func TestAnAgentKilledBeforeAContainerRestartedRestartsIt(t *testing.T) {
	host := fakeContainers(t, map[string]string{"suite-clamav": "running"})
	clamdAnswers(t, host, func(string, int, int) bool { return true })
	shortRestartTimeout(t)
	c := clamavReplicaConfig("", t.TempDir())
	c.execReplicas = nil
	c.statePath = filepath.Join(t.TempDir(), "state.json")
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha, conf string) {
		srv := manifestServerWithSha(t, "cl1", "clamav", sha, map[string]string{"clamd.conf": conf})
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "cl1", ServiceType: "clamav", CollectConfig: true}})
	}
	apply("sha-A", "MaxThreads 4")

	container := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		out, err := container(ctx, argv)
		if copiesInto("suite-clamav")(argv) {
			panic("killed")
		}
		return out, err
	}
	s = killedAt(t, c.statePath, func() { apply("sha-B", "MaxThreads 5") })
	runContainerCommand = container

	// The file is in place already, but clamd still runs on the one before.
	ran := len(host.ran)
	apply("sha-B", "MaxThreads 5")
	if s.LastApplied["cl1"] != "sha-B" || !slices.Contains(host.ran[ran:], "restart suite-clamav") {
		t.Fatalf("applied %q, ran %q; want a restart", s.LastApplied["cl1"], host.ran[ran:])
	}
}

func TestAKilledAgentRemovesOnlyFilesItOverwroteInEachContainer(t *testing.T) {
	want, withdrawn := map[string]string{"options.inc": "NEW"}, map[string]string{"logging.inc": "level = A;"}
	for _, test := range []struct {
		name          string
		at            string
		first, second string // what each container holds once the config is withdrawn
	}{
		{"before the first copy", "test-rspamd-1", "BY HAND 1", "BY HAND 2"},
		{"between two containers", "test-rspamd-2", "", "BY HAND 2"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newKilledRspamd(t, "test-rspamd-1", "test-rspamd-2")
			f.host.files["test-rspamd-1:/etc/rspamd/local.d/options.inc"] = "BY HAND 1"
			f.host.files["test-rspamd-2:/etc/rspamd/local.d/options.inc"] = "BY HAND 2"
			f.killed(copiesInto(test.at), "sha-B", want)
			// Killed the same way when it tries again.
			f.killed(copiesInto(test.at), "sha-B", want)
			f.apply("sha-A", withdrawn)
			f.expectFile("test-rspamd-1", "options.inc", test.first)
			f.expectFile("test-rspamd-2", "options.inc", test.second)
			if _, err := os.Stat(filepath.Join(f.c.managedRoot, applyRecipes["rspamd"].targetDir, "options.inc")); !os.IsNotExist(err) {
				t.Fatalf("staged copy: %v; want it gone", err)
			}
			if f.s.LastApplied["rs1"] != "sha-A" || len(f.s.Unrestored) != 0 {
				t.Fatalf("state = %+v; want A applied", f.s)
			}
		})
	}
}

func TestAnAgentKilledWhilePuttingAFileBackKeepsWhatItPutBack(t *testing.T) {
	f := newKilledRspamd(t, "test-rspamd-1")
	f.host.files["test-rspamd-1:/etc/rspamd/local.d/options.inc"] = "BY HAND"
	command := runApplyCommand
	runApplyCommand = func(context.Context, []string) ([]byte, error) { return nil, errors.New("exit status 1") }
	// The check refuses the config: logging.inc is put back last, after options.inc.
	f.killed(removesIn("test-rspamd-1"), "sha-B", map[string]string{"logging.inc": "bad", "options.inc": "NEW"})
	runApplyCommand = command
	f.apply("sha-A", map[string]string{"groups.conf": "A"})
	f.expectFile("test-rspamd-1", "options.inc", "BY HAND")
	f.expectFile("test-rspamd-1", "logging.inc", "")
}

func TestAnAgentKilledAfterAFailedRollbackKeepsTheFileItPutsBackLater(t *testing.T) {
	f := newKilledRspamd(t, "test-rspamd-1")
	f.host.files["test-rspamd-1:/etc/rspamd/local.d/options.inc"] = "BY HAND"
	container, command := runContainerCommand, runApplyCommand
	refused := false
	runApplyCommand = func(context.Context, []string) ([]byte, error) {
		refused = true
		return nil, errors.New("exit status 1")
	}
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if refused && copiesInto("test-rspamd-1")(argv) {
			return []byte("no space left on device"), errors.New("exit status 1")
		}
		return container(ctx, argv)
	}
	f.apply("sha-B", map[string]string{"options.inc": "bad"})
	runContainerCommand, runApplyCommand = container, command
	f.expectFile("test-rspamd-1", "options.inc", "bad")
	// Put back, and overwritten again, when the agent is killed at the check.
	runApplyCommand = func(context.Context, []string) ([]byte, error) { panic("killed") }
	f.s = killedAt(t, f.c.statePath, func() { f.apply("sha-C", map[string]string{"options.inc": "NEW"}) })
	runApplyCommand = command
	f.expectFile("test-rspamd-1", "options.inc", "NEW")
	f.apply("sha-A", map[string]string{"logging.inc": "level = A;"})
	f.expectFile("test-rspamd-1", "options.inc", "BY HAND")
}

func TestAnAgentKilledWhileRemovingAFileRemovesItEverywhere(t *testing.T) {
	const key = "dkim/x.example.test.s1.key"
	for _, at := range []string{"test-rspamd-1", "test-rspamd-2"} {
		t.Run(at, func(t *testing.T) {
			f := newKilledRspamd(t, "test-rspamd-1", "test-rspamd-2")
			withdrawn := map[string]string{"logging.inc": "level = A;"}
			f.apply("sha-B", map[string]string{key: "KEY"})
			f.killed(removesIn(at), "sha-A", withdrawn)
			f.apply("sha-A", withdrawn)
			f.expectFile("test-rspamd-1", key, "")
			f.expectFile("test-rspamd-2", key, "")
			if f.s.LastApplied["rs1"] != "sha-A" {
				t.Fatalf("state = %+v; want A applied", f.s)
			}
		})
	}
}

func TestAnAgentKilledBeforeItUnsetMainCfValuesUnsetsThem(t *testing.T) {
	postconf := map[string]string{}
	kill := false
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		if kill && argv[0] == "postconf" {
			panic("killed")
		}
		switch strings.Join(argv[:min(2, len(argv))], " ") {
		case "postconf -e":
			for _, setting := range argv[2:] {
				key, value, _ := strings.Cut(setting, "=")
				postconf[key] = value
			}
		case "postconf -X":
			for _, key := range argv[2:] {
				delete(postconf, key)
			}
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })
	c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json")}
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha string, files map[string]string) {
		srv := manifestServerWithSha(t, "pf1", "postfix", sha, files)
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "pf1", ServiceType: "postfix", CollectConfig: true}})
	}
	apply("sha-A", map[string]string{"a.cf": "myhostname = a.example.test\n", "b.cf": "mynetworks = 10.0.0.0/8\n"})
	kill = true
	only := map[string]string{"a.cf": "myhostname = a.example.test\n"}
	s = killedAt(t, c.statePath, func() { apply("sha-B", only) })
	kill = false
	apply("sha-B", only)
	if _, set := postconf["mynetworks"]; set || postconf["myhostname"] == "" || s.LastApplied["pf1"] != "sha-B" {
		t.Fatalf("applied %v, main.cf %v; want mynetworks unset", s.LastApplied, postconf)
	}
}

func TestMainCfKeysOfAStoppedReplicaAreUnsetOnceItRuns(t *testing.T) {
	for _, then := range []string{"starts", "is recreated"} {
		t.Run(then, func(t *testing.T) {
			host := fakeContainers(t, map[string]string{"test-pf-1": "running", "test-pf-2": "running"})
			ran := fakeCommands(t, "", "")
			c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json"),
				execPrefix: map[string]string{"pf1": "docker exec test-pf-1"}, execReplicas: map[string][]string{"pf1": {"docker exec test-pf-2"}}}
			s := state{AgentID: "a1", Credential: "cred"}
			apply := func(sha string, files map[string]string) {
				*ran = nil
				srv := manifestServerWithSha(t, "pf1", "postfix", sha, files)
				c.adminURL = srv.URL
				syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "pf1", ServiceType: "postfix", CollectConfig: true}})
			}
			unset := func(container string) bool {
				return slices.Contains(*ran, "docker exec "+container+" postconf -X mynetworks")
			}
			// No .cf file is left, so nothing else says the replica missed a change.
			withdrawn := map[string]string{"access": "x"}
			apply("sha-A", map[string]string{"access": "x", "b.cf": "mynetworks = 10.0.0.0/8\n"})
			command := runApplyCommand
			runApplyCommand = func(ctx context.Context, argv []string) ([]byte, error) {
				if slices.Contains(argv, "-X") {
					panic("killed")
				}
				return command(ctx, argv)
			}
			s = killedAt(t, c.statePath, func() { apply("sha-B", withdrawn) })
			runApplyCommand = command

			host.states["test-pf-2"] = "exited"
			apply("sha-B", withdrawn)
			if s.LastApplied["pf1"] != "sha-B" || !unset("test-pf-1") || unset("test-pf-2") {
				t.Fatalf("applied %v, ran %q; want B applied with the replica down", s.LastApplied, *ran)
			}
			s, _ = loadState(c.statePath)
			apply("sha-B", withdrawn)
			if len(*ran) != 0 {
				t.Fatalf("ran %q; want nothing done again while the replica is down", *ran)
			}
			// Given to a recreated primary meanwhile, and then a config that fails.
			host.ids["test-pf-1"] = "recreated"
			apply("sha-B", withdrawn)
			runApplyCommand = func(context.Context, []string) ([]byte, error) { return nil, errors.New("exit status 1") }
			apply("sha-C", map[string]string{"access": "y"})
			runApplyCommand = command
			if s.LastApplied["pf1"] != "sha-B" {
				t.Fatalf("applied %v; want B still in place", s.LastApplied)
			}

			host.states["test-pf-2"] = "running"
			if then == "is recreated" {
				host.ids["test-pf-2"] = "recreated-2"
			}
			apply("sha-B", withdrawn)
			if unset("test-pf-2") != (then == "starts") || !slices.Contains(*ran, "docker exec test-pf-2 postfix reload") {
				t.Fatalf("ran %q", *ran)
			}
			s, _ = loadState(c.statePath)
			if len(s.MissedPostconf["pf1"]) != 0 || len(s.Unrestored) != 0 {
				t.Fatalf("state = %+v; want nothing left to do", s)
			}
			apply("sha-B", withdrawn)
			if len(*ran) != 0 {
				t.Fatalf("ran %q; want nothing done again", *ran)
			}
		})
	}
}

func TestAFileOfARecreatedContainersImageIsNotRemoved(t *testing.T) {
	both, withdrawn := map[string]string{"options.inc": "MANAGED", "logging.inc": "x"}, map[string]string{"logging.inc": "x"}
	const image = "test-rspamd-2:/etc/rspamd/local.d/options.inc"
	for _, test := range []struct {
		name           string
		copyKept, kill bool
		inContainer    string
		want           string
	}{
		{"agent recreated too", false, false, "FROM IMAGE", "FROM IMAGE"},
		{"agent's copy still there", true, false, "FROM IMAGE", "FROM IMAGE"},
		{"agent killed while removing", true, true, "FROM IMAGE", "FROM IMAGE"},
		{"agent's own file on a volume", true, false, "MANAGED", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newKilledRspamd(t, "test-rspamd-1", "test-rspamd-2")
			f.apply("sha-A", both)
			f.host.ids["test-rspamd-2"] = "recreated"
			f.host.files[image] = test.inContainer
			if !test.copyKept {
				if err := os.RemoveAll(filepath.Join(f.c.managedRoot, "etc")); err != nil {
					t.Fatal(err)
				}
			}
			if test.kill {
				f.killed(removesIn("test-rspamd-1"), "sha-B", withdrawn)
			}
			f.apply("sha-B", withdrawn)
			f.expectFile("test-rspamd-1", "options.inc", "")
			f.expectFile("test-rspamd-2", "options.inc", test.want)
			if f.s.LastApplied["rs1"] != "sha-B" {
				t.Fatalf("state = %+v; want B applied", f.s)
			}
		})
	}
}

func TestAFileCopiedIntoAStoppedReplicaIsRemovedFromIt(t *testing.T) {
	host := fakeContainers(t, map[string]string{"test-pf-1": "running", "test-pf-2": "exited"})
	fakeCommands(t, "", "")
	c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json"),
		execPrefix: map[string]string{"pf1": "docker exec test-pf-1"}, execReplicas: map[string][]string{"pf1": {"docker exec test-pf-2"}}}
	s := state{AgentID: "a1", Credential: "cred"}
	for _, files := range []map[string]string{{"a.cf": "k = 1\n", "b.cf": "l = 2\n"}, {"a.cf": "k = 1\n"}} {
		if err := os.RemoveAll(filepath.Join(c.managedRoot, "etc")); err != nil {
			t.Fatal(err)
		}
		srv := manifestServerWithSha(t, "pf1", "postfix", "sha-"+strings.Repeat("x", len(files)), files)
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "pf1", ServiceType: "postfix", CollectConfig: true}})
	}
	for path := range host.files {
		if strings.HasSuffix(path, "/b.cf") {
			t.Fatalf("files %v; want b.cf removed", host.files)
		}
	}
}

// postfixReplicas applies configs to a Postfix in two containers, the primary
// test-pf-1 and test-pf-2, and returns the postconf and other steps it ran.
func postfixReplicas(t *testing.T) (*containerHost, *state, func(sha string, files map[string]string) []string) {
	t.Helper()
	host := fakeContainers(t, map[string]string{"test-pf-1": "running", "test-pf-2": "running"})
	ran := fakeCommands(t, "", "")
	c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json"),
		execPrefix: map[string]string{"pf1": "docker exec test-pf-1"}, execReplicas: map[string][]string{"pf1": {"docker exec test-pf-2"}}}
	s := &state{AgentID: "a1", Credential: "cred"}
	return host, s, func(sha string, files map[string]string) []string {
		*ran = nil
		srv := manifestServerWithSha(t, "pf1", "postfix", sha, files)
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, s, []ownedService{{ServiceID: "pf1", ServiceType: "postfix", CollectConfig: true}})
		if s.LastApplied["pf1"] != sha {
			t.Fatalf("applied %v; want %s", s.LastApplied, sha)
		}
		*s, _ = loadState(c.statePath)
		return *ran
	}
}

const unsetInReplica = "docker exec test-pf-2 postconf -X mynetworks"

func TestMainCfKeysWithdrawnWhileAReplicaIsStoppedAreUnsetOnceItRuns(t *testing.T) {
	for _, recreated := range []bool{false, true} {
		host, s, apply := postfixReplicas(t)
		withdrawn := map[string]string{"access": "x"}
		apply("sha-A", map[string]string{"access": "x", "b.cf": "mynetworks = 10.0.0.0/8\n"})
		host.states["test-pf-2"] = "exited"
		ran := apply("sha-B", withdrawn)
		if !slices.Contains(ran, "docker exec test-pf-1 postconf -X mynetworks") || slices.Contains(ran, unsetInReplica) {
			t.Fatalf("ran %q; want the key unset where Postfix runs", ran)
		}
		if ran := apply("sha-B", withdrawn); len(ran) != 0 {
			t.Fatalf("ran %q; want nothing done again while the replica is down", ran)
		}
		host.states["test-pf-2"] = "running"
		if recreated {
			host.ids["test-pf-2"] = "recreated"
		}
		if ran := apply("sha-B", withdrawn); slices.Contains(ran, unsetInReplica) == recreated {
			t.Fatalf("recreated: %v, ran %q", recreated, ran)
		}
		if len(s.MissedPostconf) != 0 {
			t.Fatalf("still to do: %v", s.MissedPostconf)
		}
	}
}

func TestMainCfKeysAreNotUnsetInAContainerThatNeverHadThem(t *testing.T) {
	const file = "test-pf-2:/etc/postfix/b.cf"
	for _, test := range []struct {
		name, state, inContainer string
		unset                    bool
	}{
		{"recreated", "running", "", false},
		{"recreated with a file of its image", "running", "mynetworks = 127.0.0.0/8\n", false},
		{"recreated and stopped", "exited", "", false},
		{"recreated on the same volume", "running", "mynetworks = 10.0.0.0/8\n", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			host, s, apply := postfixReplicas(t)
			apply("sha-A", map[string]string{"a.cf": "myhostname = a.example.test\n", "b.cf": "mynetworks = 10.0.0.0/8\n"})
			host.ids["test-pf-2"], host.states["test-pf-2"] = "recreated", test.state
			delete(host.files, file)
			if test.inContainer != "" {
				host.files[file] = test.inContainer
			}
			ran := apply("sha-B", map[string]string{"a.cf": "myhostname = a.example.test\n"})
			if !slices.Contains(ran, "docker exec test-pf-1 postconf -X mynetworks") || slices.Contains(ran, unsetInReplica) != test.unset {
				t.Fatalf("ran %q; want the key unset in the replica: %v", ran, test.unset)
			}
			if len(s.MissedPostconf) != 0 {
				t.Fatalf("still to do: %v; want nothing", s.MissedPostconf)
			}
		})
	}
}

func TestAFailedRollbackOfOneServiceLeavesTheOthersAlone(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1", "rs2"), "rs1 succeeded, rs2 succeeded")
	f.stuck["test-rspamd-1"] = true
	f.wants["rs1"], f.wants["rs2"] = "B", "fixed"
	f.expect(f.cycle("rs1", "rs2"), "rs1 failed, rs2 succeeded")
	f.wants["rs1"] = "A"
	f.expect(f.cycle("rs1", "rs2"), "rs1 failed")
	f.stuck = map[string]bool{}
	f.expect(f.cycle("rs1", "rs2"), "rs1 succeeded")
	f.holds("rs2", "fixed")
}

func TestARecreatedContainerNeedsNothingPutBack(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	f.failWithRollback("rs1")
	f.host.ids["test-rspamd-1"] = "recreated"
	for path := range f.host.files {
		delete(f.host.files, path)
	}
	f.broken = false
	f.wants["rs1"] = "A"
	f.expect(f.cycle("rs1"), "rs1 succeeded")
}

func TestAServiceToldToLoadAConfigThatThenFailedIsToldAgain(t *testing.T) {
	f := newRollbackFixture(t)
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	previous := runApplyCommand
	runApplyCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[len(argv)-1] == "reload" {
			return nil, errors.New("timed out")
		}
		return previous(ctx, argv)
	}
	f.wants["rs1"] = "fixed"
	f.expect(f.cycle("rs1"), "rs1 failed")
	f.holds("rs1", "A")
	// The files are back, but the service may have loaded the others.
	runApplyCommand = previous
	f.wants["rs1"] = "A"
	f.expect(f.cycle("rs1"), "rs1 succeeded")
	if !slices.Contains(f.steps, "test-rspamd-1 rspamadm control reload") {
		t.Fatalf("steps %q; want a reload", f.steps)
	}
}

func TestAContainerThatDidNotComeBackIsRestartedWithTheNextConfig(t *testing.T) {
	host := fakeContainers(t, map[string]string{"suite-clamav": "running"})
	comesBack := true
	starts := 0
	clamdAnswers(t, host, func(_ string, restarts, _ int) bool {
		if comesBack {
			starts = restarts
		}
		return restarts == starts
	})
	shortRestartTimeout(t)
	c := clamavReplicaConfig("", t.TempDir())
	c.execReplicas = nil
	c.statePath = filepath.Join(t.TempDir(), "state.json")
	services := []ownedService{{ServiceID: "cl1", ServiceType: "clamav", CollectConfig: true}}
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha, conf string) {
		srv := manifestServerWithSha(t, "cl1", "clamav", sha, map[string]string{"clamd.conf": conf})
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, services)
	}
	apply("sha-A", "MaxThreads 4")
	if s.LastApplied["cl1"] != "sha-A" {
		t.Fatalf("state = %+v; want A applied", s)
	}
	comesBack = false
	apply("sha-B", "MaxThreads 5")
	if _, ok := s.LastApplied["cl1"]; ok {
		t.Fatal("A counts as applied although clamd does not answer on it")
	}
	// A is back in place, and is what clamd is started on again.
	comesBack = true
	s.RestartBackoff = nil
	ran := len(host.ran)
	apply("sha-A", "MaxThreads 4")
	if s.LastApplied["cl1"] != "sha-A" || !slices.Contains(host.ran[ran:], "restart suite-clamav") {
		t.Fatalf("applied %q, ran %q; want a restart", s.LastApplied["cl1"], host.ran[ran:])
	}
}

func TestMainCfValuesThatWereNotPutBackAre(t *testing.T) {
	postconf := map[string]string{"smtpd_banner": "by hand"}
	refuse := false
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		switch strings.Join(argv[:min(2, len(argv))], " ") {
		case "postconf -n":
			var out strings.Builder
			for _, key := range argv[2:] {
				if value, ok := postconf[key]; ok {
					out.WriteString(key + " = " + value + "\n")
				}
			}
			return []byte(out.String()), nil
		case "postconf -e":
			if refuse {
				return nil, errors.New("exit status 1")
			}
			for _, setting := range argv[2:] {
				key, value, _ := strings.Cut(setting, "=")
				postconf[key] = value
			}
		case "postconf -X":
			if refuse {
				return nil, errors.New("exit status 1")
			}
			for _, key := range argv[2:] {
				delete(postconf, key)
			}
		case "postfix check":
			if postconf["smtpd_banner"] == "bad" {
				refuse = true
				return nil, errors.New("exit status 1")
			}
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })
	c := config{managedRoot: t.TempDir(), statePath: filepath.Join(t.TempDir(), "state.json")}
	s := state{AgentID: "a1", Credential: "cred"}
	apply := func(sha, content string) {
		srv := manifestServerWithSha(t, "pf1", "postfix", sha, map[string]string{"robin.cf": content})
		c.adminURL = srv.URL
		syncConfig(context.Background(), srv.Client(), c, &s, []ownedService{{ServiceID: "pf1", ServiceType: "postfix", CollectConfig: true}})
	}
	apply("sha-A", "myhostname = a.example.test\n")
	apply("sha-B", "myhostname = a.example.test\nsmtpd_banner = bad\nmynetworks = bad\n")
	if len(s.LastApplied) != 0 || postconf["smtpd_banner"] != "bad" {
		t.Fatalf("applied %v, main.cf %v", s.LastApplied, postconf)
	}
	refuse = false
	apply("sha-A", "myhostname = a.example.test\n")
	if _, set := postconf["mynetworks"]; set || postconf["smtpd_banner"] != "by hand" || s.LastApplied["pf1"] != "sha-A" {
		t.Fatalf("applied %v, main.cf %v; want what was there before the failed config", s.LastApplied, postconf)
	}
}

func fileState(t *testing.T, path string) (uid, gid int, mode os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	owner := ownerOf(info)
	return owner.uid, owner.gid, info.Mode().Perm()
}

func TestDKIMKeysKeepAnOwnerSetByHandAndGetItBackOnRollback(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() != 0 {
		t.Skip("needs root to give files away")
	}
	previousGroup := lookupGroup
	lookupGroup = func(name string) (*user.Group, error) { return &user.Group{Name: name, Gid: "113"}, nil }
	t.Cleanup(func() { lookupGroup = previousGroup })
	dir := t.TempDir()
	for _, test := range []struct {
		name          string
		uid, gid      int
		mode          os.FileMode
		wantUID, want int
		wantMode      os.FileMode
	}{
		{"closed by hand", 201, 202, 0o440, 201, 202, 0o440},
		{"given to a group by hand", 0, 202, 0o644, 0, 202, 0o644},
		{"written by an earlier agent", 0, 0, 0o644, 0, 113, 0o640},
	} {
		key := filepath.Join(dir, strings.ReplaceAll(test.name, " ", "-")+".key")
		if err := os.WriteFile(key, []byte("OLD"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(key, test.uid, test.gid); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(key, test.mode); err != nil {
			t.Fatal(err)
		}
		tx := &applyTx{targets: []*applyTarget{{running: true}}}
		if err := tx.backup(context.Background(), key, ""); err != nil {
			t.Fatal(err)
		}
		if err := writePrivateKey(key, []byte("NEW"), false); err != nil {
			t.Fatal(err)
		}
		if uid, gid, mode := fileState(t, key); uid != test.wantUID || gid != test.want || mode != test.wantMode {
			t.Errorf("%s: replaced as %d:%d %v", test.name, uid, gid, mode)
		}
		// Rolled back from a replaced key, and from a removed one.
		for _, remove := range []bool{false, true} {
			if remove {
				if err := os.Remove(key); err != nil {
					t.Fatal(err)
				}
			}
			if note := tx.rollback(); note != "previous config restored" {
				t.Fatalf("%s: %s", test.name, note)
			}
			if uid, gid, mode := fileState(t, key); uid != test.uid || gid != test.gid || mode != test.mode {
				t.Errorf("%s: put back as %d:%d %v (removed: %v)", test.name, uid, gid, mode, remove)
			}
			if content, _ := os.ReadFile(key); string(content) != "OLD" {
				t.Errorf("%s: put back %q", test.name, content)
			}
		}
	}
}

func TestReplacingAFileInPlaceOnlyWhereTheAgentMayNotRenameOverIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows files have no owner here")
	}
	path := filepath.Join(t.TempDir(), "a.key")
	if err := os.WriteFile(path, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	other := &fileOwner{uid: os.Geteuid(), gid: 54321}
	previous := chownFile
	t.Cleanup(func() { chownFile = previous })
	chownFile = func(string, int, int) error { return syscall.EPERM }
	if err := replaceFile(path, []byte("new"), 0o640, other); err == nil {
		t.Fatal("a file that is not the owner's was written as if it were")
	}
	if content, _ := os.ReadFile(path); string(content) != "old" {
		t.Fatalf("content = %q", content)
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := replaceFile(link, []byte("new"), 0o640, nil); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("the link was replaced by a file")
	}
	if content, _ := os.ReadFile(path); string(content) != "new" {
		t.Fatalf("content = %q", content)
	}
}

func TestAKeyClosedByHandInAContainerStaysClosed(t *testing.T) {
	host := fakeContainers(t, map[string]string{"test-only-rspamd": "running"})
	fakeCommands(t, "", "")
	previous := runContainerCommand
	var modes []os.FileMode
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[1] == "cp" && strings.HasSuffix(argv[len(argv)-1], ".key") {
			if info, err := os.Stat(argv[len(argv)-2]); err == nil {
				modes = append(modes, info.Mode().Perm())
			}
		}
		return previous(ctx, argv)
	}
	t.Cleanup(func() { runContainerCommand = previous })
	const dest = "test-only-rspamd:/etc/rspamd/local.d/dkim/example.test.s1.key"
	host.files[dest] = "OLD" // 0640, as the fake host has every file
	srv := manifestServer(t, "sp1", "rspamd", map[string]string{"dkim/example.test.s1.key": "NEW"})
	c := config{adminURL: srv.URL, managedRoot: t.TempDir(), execPrefix: map[string]string{"sp1": "docker exec test-only-rspamd"}}
	result := applyService(context.Background(), srv.Client(), c, state{AgentID: "a"}, ownedService{ServiceID: "sp1", ServiceType: "rspamd"})
	if result.status != "succeeded" || host.files[dest] != "NEW" {
		t.Fatalf("result = %+v, key %q", result, host.files[dest])
	}
	if runtime.GOOS != "windows" && !slices.Equal(modes, []os.FileMode{0o640}) {
		t.Fatalf("copied in with modes %v; want the mode it had", modes)
	}
}
