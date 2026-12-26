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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// adminIdentities is a Robin Admin that accepts heartbeats from the credentials
// in accepted ("<agent> <credential>"), and enrolls "new-agent" with
// "new-token" once, giving it "enrolled".
type adminIdentities struct {
	*httptest.Server
	mu          sync.Mutex
	accepted    map[string]bool
	enrollments int
	down        int // answers this many requests with 502 first
	seen        []string
}

func newAdminIdentities(t *testing.T, accepted ...string) *adminIdentities {
	t.Helper()
	admin := &adminIdentities{accepted: map[string]bool{}}
	for _, id := range accepted {
		admin.accepted[id] = true
	}
	admin.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		admin.mu.Lock()
		defer admin.mu.Unlock()
		if admin.down > 0 {
			admin.down--
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if r.URL.Path == "/api/fleet/agent/enroll" {
			var body struct{ AgentID, EnrollmentToken string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.AgentID != "new-agent" || body.EnrollmentToken != "new-token" || admin.enrollments > 0 {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			admin.enrollments++
			admin.accepted["new-agent enrolled"] = true
			_, _ = w.Write([]byte(`{"success":true,"data":{"agentId":"new-agent","credential":"enrolled"}}`))
			return
		}
		id := r.Header.Get("X-Robin-Agent-Id") + " " + strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if strings.HasSuffix(r.URL.Path, "/heartbeat") {
			admin.seen = append(admin.seen, id)
		}
		if !admin.accepted[id] {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"data":{}}`))
	}))
	t.Cleanup(admin.Close)
	return admin
}

func (a *adminIdentities) set(change func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	change()
}

func (a *adminIdentities) finder(t *testing.T, c config) *identityFinder {
	c.adminURL, c.statePath = a.URL, filepath.Join(t.TempDir(), "state.json")
	return &identityFinder{client: a.Client(), c: c}
}

func TestGoingOnAsAnotherAgentAppliesAndReportsEachConfigAgain(t *testing.T) {
	old := state{
		AgentID: "old-agent", Credential: "old",
		LastApplied:    map[string]string{"mx1": "sha"},
		AppliedFiles:   map[string][]string{"mx1": {"main.cf"}},
		SuccessReports: map[string]successReport{"mx1": {Due: true}},
	}
	next := old.goOnAs(state{AgentID: "new-agent", Credential: "enrolled"})
	if next.AgentID != "new-agent" || next.Credential != "enrolled" || len(next.LastApplied) != 0 || len(next.SuccessReports) != 0 || len(next.AppliedFiles["mx1"]) != 1 {
		t.Fatalf("state = %+v; want the config applied and reported again, and the files known", next)
	}
	if same := old.goOnAs(state{AgentID: "old-agent", Credential: "newer"}); same.Credential != "newer" || same.LastApplied["mx1"] != "sha" {
		t.Fatalf("state = %+v; want what the same agent applied kept", same)
	}
}

func TestAWorkingCredentialIsNotGivenUpForOneThatIsNotAccepted(t *testing.T) {
	// The environment holds an old credential and a used token; the state file a
	// newer credential, which Robin Admin rejects once by mistake.
	admin := newAdminIdentities(t, "new-agent newer")
	admin.enrollments = 1
	f := admin.finder(t, config{agentID: "new-agent", credential: "older", enrollmentToken: "new-token"})
	current := state{AgentID: "new-agent", Credential: "newer"}
	if next, found := f.find(current, nil, true); found {
		t.Fatalf("went on with %q", next.Credential)
	}
	if !f.refused {
		t.Fatal("a refused token is tried again")
	}
	if _, err := heartbeat(admin.Client(), f.c, current, nil, nil); err != nil {
		t.Fatalf("the credential works again: %v", err)
	}
	// Nothing is looked for while it does.
	seen := len(admin.seen)
	if _, found := f.find(current, nil, false); found || len(admin.seen) != seen {
		t.Fatal("another credential was tried for no reason")
	}
}

func TestAConfiguredCredentialIsUsedBeforeTheToken(t *testing.T) {
	admin := newAdminIdentities(t, "new-agent given")
	f := admin.finder(t, config{agentID: "new-agent", credential: "given", enrollmentToken: "new-token"})
	if next, found := f.find(state{AgentID: "new-agent", Credential: "stale"}, nil, true); !found || next.Credential != "given" || admin.enrollments != 0 {
		t.Fatalf("next = %+v, %v after %d enrollments", next, found, admin.enrollments)
	}
	// That one is rejected in turn: the token is what is left.
	admin.accepted = map[string]bool{}
	if next, found := f.find(state{AgentID: "new-agent", Credential: "given"}, nil, true); !found || next.Credential != "enrolled" {
		t.Fatalf("next = %+v, %v; want the enrolled one", next, found)
	}
}

func TestAnEnrolledCredentialIsKeptUntilItIsAccepted(t *testing.T) {
	admin := newAdminIdentities(t, "old-agent old")
	f := admin.finder(t, config{agentID: "new-agent", enrollmentToken: "new-token"})
	old := state{AgentID: "old-agent", Credential: "old"}
	// Robin Admin goes away between the enrollment and the first heartbeat.
	transport := admin.Client().Transport
	f.client = &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/heartbeat") {
			return nil, errors.New("connection refused")
		}
		return transport.RoundTrip(r)
	})}
	if _, found := f.find(old, nil, false); found {
		t.Fatal("went on with an identity that was not accepted")
	}
	if f.refused {
		t.Fatal("an unreachable Robin Admin is taken for a refusal")
	}
	assertPrivate(t, enrolledPath(f.c.statePath))

	// The token is used, so after a restart only the kept credential works.
	f = &identityFinder{client: admin.Client(), c: f.c}
	if next, found := f.find(old, nil, false); !found || next.AgentID != "new-agent" || next.Credential != "enrolled" || admin.enrollments != 1 {
		t.Fatalf("next = %+v, %v after %d enrollments", next, found, admin.enrollments)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// run runs the agent as s, and returns the identity it stopped for.
func (a *adminIdentities) run(ctx context.Context, f *identityFinder, s state) chan string {
	result := make(chan string, 1)
	go func() {
		next, found := runAgent(ctx, a.Client(), f.c, &s, &sshGate{now: time.Now}, 10*time.Millisecond, f)
		if !found {
			next = state{}
		}
		result <- next.AgentID + " " + next.Credential
	}()
	return result
}

func waitFor(t *testing.T, result chan string, want string) {
	t.Helper()
	select {
	case got := <-result:
		if got != want {
			t.Fatalf("the agent stopped for %q; want %q", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("the agent did not stop for %q", want)
	}
}

func TestTheAgentGoesOnWithANewCredentialOnceItsOwnIsRejected(t *testing.T) {
	admin := newAdminIdentities(t, "new-agent current")
	f := admin.finder(t, config{agentID: "new-agent", enrollmentToken: "new-token"})
	result := admin.run(context.Background(), f, state{AgentID: "new-agent", Credential: "current"})
	select {
	case got := <-result:
		t.Fatalf("the agent stopped for %q while its credential works", got)
	case <-time.After(100 * time.Millisecond):
	}
	admin.set(func() { delete(admin.accepted, "new-agent current") })
	waitFor(t, result, "new-agent enrolled")
}

func TestASwitchToAnotherAgentIsTriedUntilRobinAdminAnswers(t *testing.T) {
	admin := newAdminIdentities(t, "old-agent old")
	admin.down = 20
	f := admin.finder(t, config{agentID: "new-agent", enrollmentToken: "new-token"})
	waitFor(t, admin.run(context.Background(), f, state{AgentID: "old-agent", Credential: "old"}), "new-agent enrolled")
}

func TestARefusedSwitchLeavesTheAgentRunning(t *testing.T) {
	admin := newAdminIdentities(t, "old-agent old")
	admin.enrollments = 1
	f := admin.finder(t, config{agentID: "new-agent", enrollmentToken: "new-token"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := admin.run(ctx, f, state{AgentID: "old-agent", Credential: "old"})
	heartbeats := func() (n int) {
		admin.set(func() { n = len(admin.seen) })
		return n
	}
	for deadline := time.Now().Add(10 * time.Second); heartbeats() < 5; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the agent stopped sending heartbeats")
		}
	}
	cancel()
	waitFor(t, result, " ")
	for _, id := range admin.seen {
		if id != "old-agent old" {
			t.Fatalf("a heartbeat was sent as %q", id)
		}
	}
}

func TestSaveStateReplacesTheFileAsAWholeAndKeepsItPrivate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "state.json")
	for _, credential := range []string{"a-much-longer-credential", "short"} {
		if err := saveState(path, state{AgentID: "a", Credential: credential}); err != nil {
			t.Fatal(err)
		}
		if s, ok := loadState(path); !ok || s.Credential != credential {
			t.Fatalf("loaded %+v, %v", s, ok)
		}
	}
	assertPrivate(t, path)
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("%d files in the state directory; want no temporary one left", len(entries))
	}
}

func TestOnlyRequestsToRobinAdminGoThroughTheProxy(t *testing.T) {
	// http.ProxyFromEnvironment reads the environment once per process, so this
	// checks which requests ask it.
	proxy := newHTTPClient("https://admin.example.test:8443", false).Transport.(*http.Transport).Proxy
	local, _ := http.NewRequest(http.MethodGet, "http://rspamd:11334/stat", nil)
	if got, err := proxy(local); got != nil || err != nil {
		t.Fatalf("a local service is asked through %v (%v)", got, err)
	}
	if os.Getenv("ROBIN_AGENT_TEST_PROXY") == "" {
		out, err := captureProcessWithEnv(context.Background(), []string{os.Args[0], "-test.run=^TestOnlyRequestsToRobinAdminGoThroughTheProxy$"}, true,
			append(os.Environ(), "ROBIN_AGENT_TEST_PROXY=1", "HTTPS_PROXY=http://proxy.example.test:3128", "NO_PROXY="))
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return
	}
	admin, _ := http.NewRequest(http.MethodGet, "https://admin.example.test:8443/api", nil)
	if got, err := proxy(admin); err != nil || got == nil || got.Host != "proxy.example.test:3128" {
		t.Fatalf("Robin Admin is reached through %v (%v)", got, err)
	}
}

func TestSendsInClear(t *testing.T) {
	for address, want := range map[string]bool{
		"http://admin.example.test": true, "http://192.0.2.1:3001": true, "https://admin.example.test": false,
		"http://localhost:3001": false, "http://127.0.0.1:3001": false, "http://[::1]:3001": false,
	} {
		if sendsInClear(address) != want {
			t.Errorf("%s: want %v", address, want)
		}
	}
}

func TestCheckAlive(t *testing.T) {
	c := config{statePath: filepath.Join(t.TempDir(), "state.json")}
	if checkAlive(c.statePath, time.Now()) == nil {
		t.Fatal("an agent that never sent a heartbeat is healthy")
	}
	recordAlive(c)
	if err := checkAlive(c.statePath, time.Now()); err != nil {
		t.Fatal(err)
	}
	if checkAlive(c.statePath, time.Now().Add(aliveLimit+time.Minute)) == nil {
		t.Fatal("an agent that stopped sending heartbeats is healthy")
	}
}

// statusServer serves one manifest and answers status reports with the codes
// given, then 200.
func statusServer(t *testing.T, manifestDown *atomic.Bool, codes ...int) (*httptest.Server, *[]string) {
	t.Helper()
	files := manifestServer(t, "sp1", "rspamd", map[string]string{"local.d/a.conf": "a"})
	reports := &[]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/status") {
			var body struct{ ApplyStatus string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			*reports = append(*reports, body.ApplyStatus)
			if len(codes) > 0 {
				w.WriteHeader(codes[0])
				codes = codes[1:]
			}
			return
		}
		if manifestDown.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		http.Redirect(w, r, files.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(srv.Close)
	return srv, reports
}

func TestASuccessRobinAdminMissedIsReportedAgain(t *testing.T) {
	var down atomic.Bool
	srv, reports := statusServer(t, &down, http.StatusBadGateway)
	c := config{adminURL: srv.URL, managedRoot: t.TempDir(), applyOnly: true, statePath: filepath.Join(t.TempDir(), "state.json")}
	services := []ownedService{{ServiceID: "sp1", ServiceType: "rspamd", CollectConfig: true}}
	s := state{AgentID: "a", Credential: "c"}
	cycle := func(want string) {
		t.Helper()
		syncConfig(context.Background(), srv.Client(), c, &s, services)
		if got := strings.Join(*reports, " "); got != want {
			t.Fatalf("reports = %q; want %q", got, want)
		}
	}
	cycle("succeeded") // lost
	// The report outlives a restart of the agent.
	s, _ = loadState(c.statePath)
	cycle("succeeded succeeded")
	cycle("succeeded succeeded")

	// A failure to read the manifest hides the success until it is sent again.
	down.Store(true)
	cycle("succeeded succeeded failed")
	down.Store(false)
	cycle("succeeded succeeded failed succeeded")
	cycle("succeeded succeeded failed succeeded")
}

func TestRspamdKeysAreNeverReadableByOtherUsersOfTheHost(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no group or other bits")
	}
	calls := fakeOwnership(t, "", nil)
	mode := func(path string) os.FileMode {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}
	dir := t.TempDir()
	key := filepath.Join(dir, "a.key")

	// No Rspamd group: a new key stays readable, and one an operator closed
	// keeps its mode.
	if err := writePrivateKey(key, []byte("ONE"), false); err != nil || mode(key) != 0o644 {
		t.Fatalf("mode %v, error %v", mode(key), err)
	}
	if err := os.Chmod(key, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateKey(key, []byte("TWO"), false); err != nil || mode(key) != 0o600 {
		t.Fatalf("mode %v, error %v", mode(key), err)
	}

	// A staged copy is the agent's own.
	if err := os.Chmod(key, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateKey(key, []byte("THREE"), true); err != nil || mode(key) != 0o600 {
		t.Fatalf("mode %v, error %v", mode(key), err)
	}

	lookupGroup = func(name string) (*user.Group, error) { return &user.Group{Name: name, Gid: "113"}, nil }
	// One that is closed is not opened, not even to the group.
	if err := writePrivateKey(key, []byte("CLOSED"), false); err != nil || mode(key) != 0o600 || len(*calls) != 0 {
		t.Fatalf("mode %v, error %v, chown calls %+v", mode(key), err, *calls)
	}
	if err := os.Chmod(key, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateKey(key, []byte("FOUR"), false); err != nil || mode(key) != 0o640 {
		t.Fatalf("mode %v, error %v", mode(key), err)
	}
	// The group is given to the temporary file, before the key is in place.
	if len(*calls) != 1 || (*calls)[0].gid != 113 || (*calls)[0].uid != os.Getuid() || (*calls)[0].path == filepath.ToSlash(key) {
		t.Fatalf("chown calls = %+v", *calls)
	}
	if content, _ := os.ReadFile(key); string(content) != "FOUR" {
		t.Fatalf("key = %q", content)
	}
}

func TestRspamdKeysGoIntoAContainerFromACopyOnlyTheAgentCanReach(t *testing.T) {
	host := fakeContainers(t, map[string]string{"test-only-rspamd": "running"})
	fakeCommands(t, "", "") // nothing may reach a real container runtime
	previous := runContainerCommand
	var sourceDir, sourceFile os.FileMode
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if len(argv) == 4 && argv[1] == "cp" && strings.HasSuffix(argv[3], ".key") {
			if dir, err := os.Stat(filepath.Dir(argv[2])); err == nil {
				sourceDir = dir.Mode().Perm()
			}
			if file, err := os.Stat(argv[2]); err == nil {
				sourceFile = file.Mode().Perm()
			}
		}
		return previous(ctx, argv)
	}
	t.Cleanup(func() { runContainerCommand = previous })
	srv := manifestServer(t, "sp1", "rspamd", map[string]string{"dkim/example.test.s1.key": "KEY-PEM"})
	root := t.TempDir()
	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{"sp1": "docker exec test-only-rspamd"}}

	result := applyService(context.Background(), srv.Client(), c, state{AgentID: "a"}, ownedService{ServiceID: "sp1", ServiceType: "rspamd"})
	if result.status != "succeeded" {
		t.Fatalf("result = %+v", result)
	}
	if !strings.Contains(strings.Join(host.ran, "\n"), "KEY-PEM") {
		t.Fatalf("ran %q; want the key copied in", host.ran)
	}
	assertPrivate(t, filepath.Join(root, applyRecipes["rspamd"].targetDir, "dkim", "example.test.s1.key"))
	if runtime.GOOS != "windows" && (sourceDir != 0o700 || sourceFile != 0o644) {
		t.Fatalf("copied from a %v file in a %v directory", sourceFile, sourceDir)
	}
}
