package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCommandDiagnosticsDoNotIncludeArguments(t *testing.T) {
	var output bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&output)
	defer log.SetOutput(previous)
	cmd := agentCommand{ID: "diagnostic-command", ServiceID: "fixture", Action: "postfix.queue.list", Args: map[string]any{"password": "never-log-this"}}
	logCommandEvent("result_delivery_retry", cmd, time.Now(), 2, 503, "")
	line := output.String()
	if strings.Contains(line, "never-log-this") || strings.Contains(line, "password") {
		t.Fatal("command arguments leaked into diagnostics")
	}
	var event map[string]any
	if err := json.Unmarshal([]byte(line[strings.Index(line, "{"):]), &event); err != nil {
		t.Fatal(err)
	}
	if event["commandId"] != cmd.ID || event["attempt"] != float64(2) || event["httpStatus"] != float64(503) {
		t.Fatalf("missing lifecycle correlation: %v", event)
	}
}

func TestCommandHelper(t *testing.T) {
	path := os.Getenv("ROBIN_TEST_COMMAND_EXECUTIONS")
	if path == "" {
		return
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString("executed\n"); err != nil {
		t.Fatal(err)
	}
}

func TestPollCommandsDoesNotReplayDuplicateDelivery(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "executions")
	t.Setenv("ROBIN_TEST_COMMAND_EXECUTIONS", path)
	const action = "test.once"
	commandSpecs[action] = commandSpec{"postfix", fixed(executable, "-test.run=^TestCommandHelper$")}
	defer delete(commandSpecs, action)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var polls, results atomic.Int32
	var acked atomic.Bool
	delivered := make(chan struct{})
	var deliveredOnce sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			if results.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.WriteHeader(http.StatusOK)
			deliveredOnce.Do(func() { close(delivered) })
			return
		}
		if r.URL.Query().Get("ack") == "duplicate-command" {
			acked.Store(true)
		}
		if polls.Add(1) <= 3 {
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": []agentCommand{{ID: "duplicate-command", ServiceID: "fixture", ServiceType: "postfix", Action: action}}})
			return
		}
		select {
		case <-ctx.Done():
		case <-delivered:
		}
		_, _ = w.Write([]byte(`{"success":true,"data":[]}`))
	}))
	defer server.Close()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		pollCommands(ctx, config{adminURL: server.URL}, state{AgentID: "fixture", Credential: "fixture"}, &actionSet{actions: []string{action}})
	}()
	select {
	case <-delivered:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("result retry did not finish")
	}
	cancel()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("command poll did not stop")
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "executed\n" {
		t.Fatalf("command must execute exactly once during duplicate delivery: %q, %v", data, err)
	}
	if results.Load() != 2 || !acked.Load() {
		t.Fatalf("expected acknowledgement and two result delivery attempts: acked=%v results=%d", acked.Load(), results.Load())
	}
}

func TestCommandResultRetriesTransientFailure(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("credential missing from result retry")
		}
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	if err := reportCommandResult(context.Background(), server.Client(), server.URL, map[string]string{"Authorization": "Bearer fixture"}, map[string]any{"ok": true, "output": "once"}, agentCommand{ID: "retry"}); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 2 {
		t.Fatalf("expected two deliveries, got %d", requests.Load())
	}
}

func TestCommandResultStopsOnTerminalRejection(t *testing.T) {
	for _, code := range []int{401, 403, 404, 409} {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			w.WriteHeader(code)
		}))
		err := reportCommandResult(context.Background(), server.Client(), server.URL, nil, map[string]any{"ok": true}, agentCommand{ID: "rejected"})
		server.Close()
		if err == nil || requests.Load() != 1 {
			t.Fatalf("HTTP %d must stop without replay: requests=%d, error=%v", code, requests.Load(), err)
		}
	}
}

func TestCommandResultCancellationBoundsStalledRequest(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer server.Close()
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	if err := reportCommandResult(ctx, server.Client(), server.URL, nil, map[string]any{"ok": true}, agentCommand{ID: "deadline"}); err == nil {
		t.Fatal("cancelled delivery must fail")
	}
	if time.Since(started) > time.Second {
		t.Fatal("cancelled delivery exceeded deadline")
	}
}

func TestMetricsObservationBody(t *testing.T) {
	success := metricsObservationBody(map[string]any{"stats": "ok"}, true, "")
	if success["reachable"] != true {
		t.Fatal("successful observations must include reachable=true")
	}
	if _, exists := success["errorCode"]; exists {
		t.Fatal("successful observations must not include an error code")
	}

	failure := metricsObservationBody(map[string]any{}, false, "collection_failed")
	if failure["reachable"] != false {
		t.Fatal("failed observations must include reachable=false")
	}
	if failure["errorCode"] != "collection_failed" {
		t.Fatal("failed observations must include a bounded error code")
	}
}

func TestPostconfSettings(t *testing.T) {
	got := postconfSettings("# Managed by Robin Admin\nmessage_size_limit = 20480000\n\nnotify_classes = resource, software\n")
	want := []string{"message_size_limit=20480000", "notify_classes=resource, software"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("postconfSettings = %q, want %q", got, want)
	}
}

func TestCommandSpecsValidateArguments(t *testing.T) {
	argvs, err := commandSpecs["postfix.queue.delete"].build(map[string]any{"queueIds": []any{"4F1A2B3C4D", "ABCDE12345"}})
	if err != nil || strings.Join(argvs[0], " ") != "postsuper -d 4F1A2B3C4D -d ABCDE12345" {
		t.Fatalf("delete argv = %v, %v", argvs, err)
	}
	for _, bad := range []any{"ALL", "../x", "-d", "ab"} {
		if _, err := commandSpecs["postfix.queue.delete"].build(map[string]any{"queueIds": []any{bad}}); err == nil {
			t.Fatalf("queue ID %q must be rejected", bad)
		}
	}
	for _, bad := range []string{"-f", "a b", "a;rm", "*", ""} {
		if _, err := commandSpecs["dovecot.kick"].build(map[string]any{"user": bad}); err == nil {
			t.Fatalf("user %q must be rejected", bad)
		}
	}
	if argvs, err := commandSpecs["dovecot.quota"].build(map[string]any{}); err != nil || argvs[0][len(argvs[0])-1] != "-A" {
		t.Fatalf("quota without a user must list all users: %v, %v", argvs, err)
	}
	if _, err := runCommand(context.Background(), config{}, agentCommand{Action: "postfix.queue.list", ServiceType: "dovecot"}); err == nil {
		t.Fatal("an action must only run for its own service type")
	}
}

func TestSeenCommandsSkipsResentIDs(t *testing.T) {
	seen := newSeenCommands()
	if !seen.add("a") {
		t.Fatal("first sighting should be new")
	}
	if seen.add("a") {
		t.Fatal("re-sent id should be skipped")
	}
	seen.ids["a"] = time.Now().Add(-2 * seenCommandTTL)
	if !seen.add("a") {
		t.Fatal("expired id should be new again")
	}
}

func TestContainerExecTarget(t *testing.T) {
	cases := map[string][2]string{
		"docker exec suite-dovecot":   {"docker", "suite-dovecot"},
		"docker exec -u root mail":    {"docker", "mail"},
		"/usr/bin/podman exec -i mx1": {"/usr/bin/podman", "mx1"},
		"ssh mail1":                   {"", ""},
		"":                            {"", ""},
		"docker exec -it":             {"", ""},
		"kubectl exec pod -- sh":      {"", ""},
	}
	for prefix, want := range cases {
		cli, container := containerExecTarget(prefix)
		if cli != want[0] || container != want[1] {
			t.Errorf("containerExecTarget(%q) = %q, %q; want %q, %q", prefix, cli, container, want[0], want[1])
		}
	}
}

func TestResolveLogSourcePerService(t *testing.T) {
	t.Setenv("ROBIN_AGENT_POSTFIX_LOG_FILTER", "postfix-mx/")
	t.Setenv("ROBIN_AGENT_LOG_MX_2_FILE", "/var/log/mx2/mail.log")
	t.Setenv("ROBIN_AGENT_LOG_MX_3_CONTAINER", "mx3")
	t.Setenv("ROBIN_AGENT_LOG_MX_4_CONTAINER_LABEL", "com.example.role=mail")

	mx1, _ := resolveLogSource("postfix", "mx-1")
	if mx1.file != "/var/log/mail.log" || mx1.filter != "postfix-mx/" || mx1.container != "" {
		t.Errorf("mx-1 should use the type-level settings, got %+v", mx1)
	}
	mx2, _ := resolveLogSource("postfix", "mx-2")
	if mx2.file != "/var/log/mx2/mail.log" || mx2.filter != "" {
		t.Errorf("mx-2 should read its own unfiltered file, got %+v", mx2)
	}
	mx3, _ := resolveLogSource("postfix", "mx-3")
	if mx3.container != "mx3" || mx3.filter != "postfix-mx/" {
		t.Errorf("mx-3 should follow its container with the type filter, got %+v", mx3)
	}
	mx4, _ := resolveLogSource("postfix", "mx-4")
	if mx4.containerLabel != "com.example.role=mail" || mx4.file != "" || mx4.unit != "" {
		t.Errorf("mx-4 should select Docker containers by label, got %+v", mx4)
	}
}

func TestApplyServiceReportsWrittenFileCount(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/fleet/agent/services/pf1/manifest":
			_, _ = w.Write([]byte(`{"success":true,"data":{"serviceId":"pf1","serviceType":"postfix","sha256":"abc","files":[` +
				`{"fileName":"robin-tls.cf","payloadKind":"text"},{"fileName":"robin-admin.tls.values.json","payloadKind":"json"}]}}`))
		case "/api/fleet/agent/services/pf1/files/robin-tls.cf":
			_, _ = w.Write([]byte(`{"success":true,"data":{"fileName":"robin-tls.cf","payloadKind":"text","payload":"smtpd_tls_security_level = may\n"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	c := config{adminURL: srv.URL, managedRoot: root, applyOnly: true, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "pf1", ServiceType: "postfix"})

	// The JSON values payload is metadata, not a file, so one file is written.
	if result.status != "succeeded" || result.files != 1 || result.manifestSha != "abc" {
		t.Fatalf("applyService = %+v; want succeeded with 1 file", result)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "postfix", "robin-tls.cf")); err != nil {
		t.Fatalf("rendered file not written: %v", err)
	}
}

func TestApplyServiceReplacesAManagedFileAsAWhole(t *testing.T) {
	payload := "smtpd_tls_security_level = may\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/fleet/agent/services/pf1/manifest":
			_, _ = w.Write([]byte(`{"success":true,"data":{"serviceId":"pf1","serviceType":"postfix","sha256":"abc","files":[{"fileName":"robin-tls.cf","payloadKind":"text"}]}}`))
		case "/api/fleet/agent/services/pf1/files/robin-tls.cf":
			body, _ := json.Marshal(map[string]any{"success": true, "data": map[string]string{"fileName": "robin-tls.cf", "payloadKind": "text", "payload": payload}})
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	dir := filepath.Join(root, "etc", "postfix")
	target := filepath.Join(dir, "robin-tls.cf")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("smtpd_tls_security_level = none\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	// A second name for the file that was there: written into in place, it
	// would show the new content, and half of it to a reader in between.
	before := filepath.Join(root, "before")
	if err := os.Link(target, before); err != nil {
		t.Skipf("no hard links here: %v", err)
	}

	c := config{adminURL: srv.URL, managedRoot: root, applyOnly: true, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "pf1", ServiceType: "postfix"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	if content, _ := os.ReadFile(target); string(content) != payload {
		t.Fatalf("content = %q", content)
	}
	if content, _ := os.ReadFile(before); string(content) != "smtpd_tls_security_level = none\n" {
		t.Fatalf("the file was written into in place: the one from before holds %q", content)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "robin-tls.cf" {
		t.Fatalf("left beside the file: %v (%v)", entries, err)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(target); err != nil || info.Mode().Perm() != 0o640 {
			t.Fatalf("mode = %v (%v); want the 0640 it had", info.Mode().Perm(), err)
		}
	}
}

func TestWritingAManagedFileKeepsWhatAnOperatorSetOnIt(t *testing.T) {
	dir := t.TempDir()
	read := func(path string) string {
		t.Helper()
		content, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(content)
	}
	// A new file, in a directory that is there.
	path := filepath.Join(dir, "main.cf")
	if err := writeManagedFile(path, []byte("one"), 0o644, true); err != nil || read(path) != "one" {
		t.Fatalf("new file: %q (%v)", read(path), err)
	}
	// An empty one takes the place of a longer one.
	if err := writeManagedFile(path, nil, 0o644, true); err != nil || read(path) != "" {
		t.Fatalf("emptied file: %q (%v)", read(path), err)
	}
	// A directory in the file's place fails, and stays.
	if err := os.Mkdir(filepath.Join(dir, "taken"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeManagedFile(filepath.Join(dir, "taken"), []byte("x"), 0o644, true); err == nil {
		t.Fatal("a directory was written as a file")
	}
	if info, err := os.Stat(filepath.Join(dir, "taken")); err != nil || !info.IsDir() {
		t.Fatalf("the directory is gone (%v)", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 2 {
		t.Fatalf("a temporary file was left: %v", entries)
	}
	if runtime.GOOS == "windows" {
		return
	}
	mode := func(path string) os.FileMode {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode().Perm()
	}
	if mode(path) != 0o644 {
		t.Fatalf("new file mode = %v", mode(path))
	}
	// A mode set by hand stays, except on a file that must be closed.
	if err := os.Chmod(path, 0o660); err != nil {
		t.Fatal(err)
	}
	if err := writeManagedFile(path, []byte("two"), 0o644, true); err != nil || mode(path) != 0o660 || read(path) != "two" {
		t.Fatalf("kept mode: %v %q (%v)", mode(path), read(path), err)
	}
	if err := writeManagedFile(path, []byte("three"), 0o600, false); err != nil || mode(path) != 0o600 || read(path) != "three" {
		t.Fatalf("closed mode: %v %q (%v)", mode(path), read(path), err)
	}
	// A link stays one, and what it points to is replaced.
	link := filepath.Join(dir, "link.cf")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := writeManagedFile(link, []byte("four"), 0o644, true); err != nil || read(path) != "four" || mode(path) != 0o600 {
		t.Fatalf("through a link: %v %q (%v)", mode(path), read(path), err)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("the link was replaced by a file")
	}
	// A file that is the agent's own already is given to no one.
	previous := chownFile
	t.Cleanup(func() { chownFile = previous })
	var asked [][2]int
	chownFile = func(_ string, uid, gid int) error {
		asked = append(asked, [2]int{uid, gid})
		return nil
	}
	if err := writeManagedFile(path, []byte("five"), 0o644, true); err != nil || len(asked) != 0 {
		t.Fatalf("a file that is the agent's own was given away: %v (%v)", asked, err)
	}
}

func TestOnlyKnownArgumentsAreACommandAndTheRestStartNoAgent(t *testing.T) {
	for _, test := range []struct {
		args []string
		want string
	}{
		{nil, ""},
		{[]string{"health"}, "health"},
		{[]string{"logs", "preview", "--service", "pf1"}, "logs preview"},
		{[]string{"logs", "preview"}, "logs preview"},
		{[]string{"--version"}, "version"},
		{[]string{"-version"}, "version"},
		{[]string{"-v"}, "version"},
	} {
		if got, err := subcommand(test.args); err != nil || got != test.want {
			t.Errorf("subcommand(%q) = %q, %v; want %q", test.args, got, err, test.want)
		}
	}
	// "health" is what an agent from before it would be asked by a newer health check.
	for _, args := range [][]string{{"healthcheck"}, {"health", "now"}, {"status"}, {"logs"}, {"logs", "tail"}, {"run"}, {""}} {
		if got, err := subcommand(args); err == nil {
			t.Errorf("subcommand(%q) = %q; want an error", args, got)
		} else if !strings.Contains(err.Error(), args[0]) {
			t.Errorf("subcommand(%q): %v does not name the argument", args, err)
		}
	}
}

func TestHealthFailsOnceNoHeartbeatWasTriedForSeveralCycles(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "state.json")
	now := time.Now()
	if err := checkAlive(statePath, now); err == nil {
		t.Fatal("healthy before any heartbeat was tried")
	}
	recordAlive(config{statePath: statePath})
	if err := checkAlive(statePath, now); err != nil {
		t.Fatalf("unhealthy right after a heartbeat attempt: %v", err)
	}
	if err := checkAlive(statePath, now.Add(aliveLimit-time.Second)); err != nil {
		t.Fatalf("unhealthy within the limit: %v", err)
	}
	if err := checkAlive(statePath, now.Add(aliveLimit+time.Minute)); err == nil || !strings.Contains(err.Error(), "no heartbeat attempt") {
		t.Fatalf("healthy after the limit: %v", err)
	}
	// A later attempt makes it healthy again, and leaves the state file alone.
	old := now.Add(-time.Hour)
	if err := os.Chtimes(alivePath(statePath), old, old); err != nil {
		t.Fatal(err)
	}
	if err := checkAlive(statePath, now); err == nil {
		t.Fatal("healthy with an old attempt")
	}
	recordAlive(config{statePath: statePath})
	if err := checkAlive(statePath, time.Now()); err != nil {
		t.Fatalf("unhealthy after a new attempt: %v", err)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatalf("the state file was written: %v", err)
	}
}

func TestExecArgvQuotesArgumentsForSSH(t *testing.T) {
	c := config{execPrefix: map[string]string{"pf1": "ssh -o BatchMode=yes mail1", "pf2": "docker exec mx"}}
	got := c.execArgv("pf1", []string{"postconf", "-e", "notify_classes=resource, software", "it's"})
	want := []string{"ssh", "-o", "BatchMode=yes", "mail1", "postconf", "-e", "'notify_classes=resource, software'", `'it'\''s'`}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("ssh execArgv = %q; want %q", got, want)
	}
	// docker exec passes argv straight through; no shell is involved.
	if got := c.execArgv("pf2", []string{"postconf", "-e", "a=b c"}); got[len(got)-1] != "a=b c" {
		t.Errorf("docker execArgv quoted an argument: %q", got)
	}
}

func TestExecPrefixListsReplicasOfAServiceInOrder(t *testing.T) {
	t.Setenv("ROBIN_ADMIN_URL", "http://admin")
	t.Setenv("ROBIN_AGENT_EXEC_PREFIX", "rspamd=docker exec suite-rspamd, mail=ssh mail1,rspamd=docker exec suite-rspamd-2,"+
		"rspamd=docker exec suite-rspamd,rspamd=docker exec suite-rspamd-3,rspamd=docker exec suite-rspamd-2")
	c, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if c.execPrefix["rspamd"] != "docker exec suite-rspamd" || c.execPrefix["mail"] != "ssh mail1" {
		t.Fatalf("first prefixes = %q; want each service's first entry", c.execPrefix)
	}
	if got := strings.Join(c.execReplicas["rspamd"], ","); got != "docker exec suite-rspamd-2,docker exec suite-rspamd-3" {
		t.Fatalf("rspamd replicas = %q; want each other container once, in order", got)
	}
	if len(c.execReplicas["mail"]) != 0 {
		t.Fatalf("a service listed once has replicas: %q", c.execReplicas["mail"])
	}
}

func TestFilesReachAServiceOnlyIfTheyReachEachReplica(t *testing.T) {
	services := []ownedService{{ServiceID: "rs1", ServiceType: "rspamd"}, {ServiceID: "rs2", ServiceType: "rspamd"}}
	c := config{
		execPrefix:   map[string]string{"rs1": "docker exec rspamd-a", "rs2": "docker exec rspamd-b"},
		execReplicas: map[string][]string{"rs1": {"docker exec rspamd-a2"}, "rs2": {"ssh mail2"}},
	}
	reports := serviceReports(c, services, func(string, string) bool { return true })
	if !reports["rs1"].FileDelivery || reports["rs2"].FileDelivery {
		t.Fatalf("file delivery = %v, %v; want only the service whose replicas are all containers",
			reports["rs1"].FileDelivery, reports["rs2"].FileDelivery)
	}
}

func TestManagedRelPath(t *testing.T) {
	ok := map[string]string{"local.conf": "local.conf", "maps/allow.map": "maps/allow.map", "./a/../b.conf": "b.conf"}
	for in, want := range ok {
		if got, valid := managedRelPath(in); !valid || got != want {
			t.Errorf("managedRelPath(%q) = %q, %v; want %q", in, got, valid, want)
		}
	}
	for _, in := range []string{"../etc/passwd", "/etc/passwd", "..", "", "maps/../../x"} {
		if _, valid := managedRelPath(in); valid {
			t.Errorf("managedRelPath(%q) accepted a path outside the directory", in)
		}
	}
}

func TestApplyServiceKeepsSubdirectoriesAndRefusesSSH(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/fleet/agent/services/rs1/manifest":
			_, _ = w.Write([]byte(`{"success":true,"data":{"serviceId":"rs1","serviceType":"rspamd","sha256":"m1","files":[{"fileName":"maps/allow.map","payloadKind":"text"}]}}`))
		case "/api/fleet/agent/services/rs1/files/maps%2Fallow.map", "/api/fleet/agent/services/rs1/files/maps/allow.map":
			_, _ = w.Write([]byte(`{"success":true,"data":{"fileName":"maps/allow.map","payloadKind":"text","payload":"example.test\n"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	c := config{adminURL: srv.URL, managedRoot: root, applyOnly: true, execPrefix: map[string]string{}}
	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"}); result.status != "succeeded" {
		t.Fatalf("applyService = %+v; want succeeded", result)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "rspamd", "local.d", "maps", "allow.map")); err != nil {
		t.Fatalf("map not written under maps/: %v", err)
	}

	c = config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{"rs1": "ssh mail1"}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"})
	if result.status != "failed" || !strings.Contains(result.message, "ssh") {
		t.Fatalf("ssh apply = %+v; want failed naming ssh", result)
	}
}

func TestAccessKind(t *testing.T) {
	cases := map[string]string{
		"":                           "local",
		"docker exec suite-postfix":  "container",
		"podman exec -i mx1":         "container",
		"ssh -o BatchMode=yes mail1": "ssh",
		"kubectl exec pod --":        "other",
	}
	for prefix, want := range cases {
		if got := accessKind(prefix); got != want {
			t.Errorf("accessKind(%q) = %q; want %q", prefix, got, want)
		}
	}
}

func TestServiceReportsListOnlyActionsWhoseToolsExist(t *testing.T) {
	c := config{execPrefix: map[string]string{"mx": "ssh mail1"}, applyOnly: true}
	services := []ownedService{
		{ServiceID: "mx", ServiceType: "postfix", CollectMetrics: true},
		{ServiceID: "imap", ServiceType: "dovecot", CollectConfig: true},
		{ServiceID: "logs-only", ServiceType: "postfix", CollectLogs: true},
	}
	// postcat is missing on mx; dovecot has doveadm but no doveconf, and no quota plugin.
	has := func(serviceID, tool string) bool {
		return !(serviceID == "mx" && tool == "postcat") && !(serviceID == "imap" && (tool == "doveconf" || tool == "action:dovecot.quota"))
	}
	reports := serviceReports(c, services, has)

	mx := reports["mx"]
	if mx.Access != "ssh" || mx.FileDelivery || !mx.ApplyOnly {
		t.Errorf("mx report = %+v; want ssh, no file delivery, apply-only", mx)
	}
	joined := strings.Join(mx.Actions, ",")
	if strings.Contains(joined, "postfix.queue.show") || !strings.Contains(joined, "postfix.queue.list") {
		t.Errorf("mx actions = %s; want queue.list without queue.show", joined)
	}
	imap := strings.Join(reports["imap"].Actions, ",")
	if strings.Contains(imap, "dovecot.reload") || strings.Contains(imap, "dovecot.quota") || !strings.Contains(imap, "dovecot.who") {
		t.Errorf("imap actions = %s; want who, but not reload (doveconf missing) or quota (no plugin)", imap)
	}
	if reports["imap"].Access != "local" || !reports["imap"].FileDelivery {
		t.Errorf("imap report = %+v; want local with file delivery", reports["imap"])
	}
	if len(reports["logs-only"].Actions) != 0 {
		t.Errorf("a logs-only service advertised actions: %v", reports["logs-only"].Actions)
	}
}

func TestOfferServicesHandsTheApplierOnlyTheLatestList(t *testing.T) {
	applies := make(chan []ownedService, 1)
	offerServices(applies, []ownedService{{ServiceID: "first"}})
	// The applier is busy: the next list replaces the one it has not taken.
	offerServices(applies, []ownedService{{ServiceID: "second"}})
	if got := <-applies; len(got) != 1 || got[0].ServiceID != "second" {
		t.Fatalf("applier got %v, want the second list", got)
	}
	select {
	case got := <-applies:
		t.Fatalf("applier got a stale list %v", got)
	default:
	}
}

func TestHeartbeatGoesOnDuringALongApplyAndTheAgentStopsOnlyOnceTheApplyHas(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	applies := make(chan []ownedService, 1)
	applies <- []ownedService{{ServiceID: "cl1"}}
	applying, release := make(chan struct{}), make(chan struct{})
	var stopped atomic.Bool
	applyLoop := func() {
		<-applies
		close(applying)
		<-release // a restart waiting for clamd
		stopped.Store(true)
	}
	var beats atomic.Int32
	beat := func() { beats.Add(1) }
	collect := func() ([]ownedService, bool) { return []ownedService{{ServiceID: "cl1"}}, true }
	done := make(chan struct{})
	go func() {
		defer close(done)
		runCycles(ctx, 5*time.Millisecond, applies, applyLoop, beat, collect)
	}()

	<-applying
	deadline := time.After(5 * time.Second)
	for beats.Load() < 3 {
		select {
		case <-deadline:
			t.Fatalf("%d heartbeats while config was applied; want them to go on", beats.Load())
		case <-time.After(5 * time.Millisecond):
		}
	}
	// The latest list waits for the applier.
	if got := <-applies; len(got) != 1 || got[0].ServiceID != "cl1" {
		t.Fatalf("applier offered %v", got)
	}

	cancel()
	select {
	case <-done:
		t.Fatal("the agent stopped while an apply was under way")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the agent did not stop once the apply had")
	}
	if !stopped.Load() {
		t.Fatal("the agent stopped before the apply")
	}
}

func TestHeartbeatGoesOnDuringASlowCollectionWhichNoOtherJoins(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	release := make(chan struct{})
	var beats, collections atomic.Int32
	collect := func() ([]ownedService, bool) {
		collections.Add(1)
		<-release // a service that takes its whole timeout to answer
		return nil, false
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		runCycles(ctx, 5*time.Millisecond, make(chan []ownedService, 1), func() { <-ctx.Done() }, func() { beats.Add(1) }, collect)
	}()
	waitFor := func(what string, met func() bool) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); !met(); time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("no %s; %d heartbeats, %d collections", what, beats.Load(), collections.Load())
			}
		}
	}
	waitFor("heartbeats during the collection", func() bool { return beats.Load() >= 3 })
	if got := collections.Load(); got != 1 {
		t.Fatalf("%d collections at once; want 1", got)
	}
	close(release)
	waitFor("further collection", func() bool { return collections.Load() >= 2 })
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the agent did not stop")
	}
}

func TestApplyConfigLoopStopsWithTheAgent(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		applyConfigLoop(ctx, http.DefaultClient, config{}, &state{}, make(chan []ownedService))
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("applyConfigLoop kept running after the agent stopped")
	}
}

func TestApplyServicesAreAppliedInFullWhileTheRestOnlyStage(t *testing.T) {
	t.Setenv("ROBIN_ADMIN_URL", "http://admin")
	t.Setenv("ROBIN_AGENT_APPLY_ONLY", "1")
	t.Setenv("ROBIN_AGENT_APPLY_SERVICES", " suite-clamav ,,rspamd")
	c, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if c.stagesOnly("suite-clamav") || c.stagesOnly("rspamd") || !c.stagesOnly("suite-dovecot") {
		t.Fatalf("applyServices = %v; want suite-clamav and rspamd applied, the rest staged", c.applyServices)
	}
	t.Setenv("ROBIN_AGENT_APPLY_ONLY", "")
	if c, _ := loadConfig(); c.stagesOnly("suite-dovecot") {
		t.Fatal("a service stages only, without apply-only")
	}
}
