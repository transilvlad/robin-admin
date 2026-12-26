package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// postfixServer serves a manifest of .cf files with the given contents.
func postfixServer(t *testing.T, files map[string]string) *httptest.Server {
	return manifestServer(t, "pf1", "postfix", files)
}

// manifestServer serves one service's manifest of text files.
func manifestServer(t *testing.T, serviceID, serviceType string, files map[string]string) *httptest.Server {
	t.Helper()
	return manifestServerWithSha(t, serviceID, serviceType, "m", files)
}

func manifestServerWithSha(t *testing.T, serviceID, serviceType, sha string, files map[string]string) *httptest.Server {
	t.Helper()
	base := "/api/fleet/agent/services/" + serviceID
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == base+"/manifest" {
			var entries []string
			for name := range files {
				entries = append(entries, `{"fileName":"`+name+`","payloadKind":"text"}`)
			}
			slices.Sort(entries)
			_, _ = w.Write([]byte(`{"success":true,"data":{"serviceId":"` + serviceID + `","serviceType":"` + serviceType + `","sha256":"` + sha + `","files":[` + strings.Join(entries, ",") + `]}}`))
			return
		}
		name := strings.TrimPrefix(r.URL.Path, base+"/files/")
		content, ok := files[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"data":{"fileName":"` + name + `","payloadKind":"text","payload":` + jsonString(content) + `}}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func jsonString(value string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), "\n", `\n`) + `"`
}

// fakeCommands records apply steps and fails the one named in failOn.
func fakeCommands(t *testing.T, failOn string, postconfN string) *[]string {
	t.Helper()
	var ran []string
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		ran = append(ran, strings.Join(argv, " "))
		if argv[0] == failOn {
			return []byte("fatal: bad config"), errors.New("exit status 1")
		}
		if len(argv) > 1 && argv[0] == "postconf" && argv[1] == "-n" {
			return []byte(postconfN), nil
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })
	return &ran
}

func TestApplyRestoresPreviousConfigWhenValidationFails(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "etc", "postfix")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "robin-tls.cf"), []byte("smtpd_tls_security_level = may\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := postfixServer(t, map[string]string{"robin-tls.cf": "smtpd_tls_security_level = encrypt\n", "robin-new.cf": "smtpd_banner = hi\n"})
	ran := fakeCommands(t, "postfix", "smtpd_tls_security_level = may\n")

	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "pf1", ServiceType: "postfix"})

	if result.status != "failed" || !strings.Contains(result.message, "previous config restored") {
		t.Fatalf("applyService = %+v; want failed with the previous config restored", result)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "robin-tls.cf")); string(data) != "smtpd_tls_security_level = may\n" {
		t.Fatalf("changed file not restored: %q", data)
	}
	if _, err := os.Stat(filepath.Join(dir, "robin-new.cf")); !os.IsNotExist(err) {
		t.Fatalf("new file not removed on rollback: %v", err)
	}
	joined := strings.Join(*ran, "\n")
	for _, want := range []string{"postconf -e smtpd_tls_security_level=may", "postconf -X smtpd_banner"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("main.cf not restored with %q; ran:\n%s", want, joined)
		}
	}
}

func TestApplyDeletesFilesDroppedFromTheManifest(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "etc", "postfix")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "robin-old.cf"), []byte("smtpd_banner = old\nmyhostname = mx\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "main.cf"), []byte("unmanaged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := postfixServer(t, map[string]string{"robin-tls.cf": "myhostname = mx\n"})
	ran := fakeCommands(t, "", "smtpd_banner = old\nmyhostname = mx\n")

	c := config{adminURL: srv.URL, managedRoot: root, execPrefix: map[string]string{}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}, AppliedFiles: map[string][]string{"pf1": {"robin-old.cf", "../main.cf"}}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "pf1", ServiceType: "postfix"})

	if result.status != "succeeded" || strings.Join(result.applied, ",") != "robin-tls.cf" || !strings.Contains(result.message, "1 removed") {
		t.Fatalf("applyService = %+v; want succeeded with one file removed", result)
	}
	if _, err := os.Stat(filepath.Join(dir, "robin-old.cf")); !os.IsNotExist(err) {
		t.Fatalf("dropped file still present: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "main.cf")); err != nil {
		t.Fatalf("a name outside the managed directory was touched: %v", err)
	}
	// myhostname is still set by a current file, so only smtpd_banner goes.
	if joined := strings.Join(*ran, "\n"); !strings.Contains(joined, "postconf -X smtpd_banner\n") || strings.Contains(joined, "-X smtpd_banner myhostname") {
		t.Fatalf("unexpected postconf steps:\n%s", joined)
	}
}

// containerHost is a fake container host. Containers listed in states exist,
// "running" or "stopped", with the ID in ids or else "<name>-1"; any other
// does not. Each has files, keyed "<container>:<path>": cp in and out, and
// exec rm, act on them. Every command but inspect is recorded in ran, a cp in
// as "cp <container>:<path> <content>".
type containerHost struct {
	states map[string]string
	ids    map[string]string
	files  map[string]string
	ran    []string
	// users is each container's configured user, for inspect's {{.Config.User}}.
	users map[string]string
}

func fakeContainers(t *testing.T, states map[string]string) *containerHost {
	t.Helper()
	host := &containerHost{states: states, ids: map[string]string{}, files: map[string]string{}, users: map[string]string{}}
	previous := runContainerCommand
	runContainerCommand = func(_ context.Context, argv []string) ([]byte, error) {
		switch argv[1] {
		case "inspect":
			container := argv[len(argv)-1]
			state, ok := host.states[container]
			if !ok {
				return []byte("Error: No such container: " + container), errors.New("exit status 1")
			}
			if slices.Contains(argv, "{{.Config.User}}") {
				return []byte(host.users[container] + "\n"), nil
			}
			id := host.ids[container]
			if id == "" {
				id = container + "-1"
			}
			return []byte(id + " " + strconv.FormatBool(state == "running") + "\n"), nil
		case "cp":
			archive := ""
			if argv[2] == "-a" {
				archive = "-a "
				argv = append(argv[:2:2], argv[3:]...)
			}
			if argv[3] == "-" {
				content, ok := host.files[argv[2]]
				if !ok {
					return []byte("Error: Could not find the file " + argv[2]), errors.New("exit status 1")
				}
				return tarOf(t, content), nil
			}
			if strings.HasSuffix(argv[2], "/.") {
				break // a directory made ready for files
			}
			content, _ := os.ReadFile(argv[2])
			host.files[argv[3]] = string(content)
			host.ran = append(host.ran, "cp "+archive+argv[3]+" "+strings.TrimSpace(string(content)))
		case "exec":
			if len(argv) == 6 && argv[3] == "rm" {
				delete(host.files, argv[2]+":"+argv[5])
			}
			host.ran = append(host.ran, strings.Join(argv[1:], " "))
		default:
			host.ran = append(host.ran, strings.Join(argv[1:], " "))
		}
		return nil, nil
	}
	t.Cleanup(func() { runContainerCommand = previous })
	return host
}

// tarOf is a file as `docker cp <container>:<path> -` writes it.
func tarOf(t *testing.T, content string) []byte {
	t.Helper()
	var out bytes.Buffer
	archive := tar.NewWriter(&out)
	if err := archive.WriteHeader(&tar.Header{Name: "file", Mode: 0o640, Size: int64(len(content)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func rspamdReplicaConfig(root string) config {
	return config{adminURL: "", managedRoot: root,
		execPrefix:   map[string]string{"rs1": "docker exec suite-rspamd"},
		execReplicas: map[string][]string{"rs1": {"docker exec suite-rspamd-2", "docker exec suite-rspamd-3"}}}
}

func TestApplyReachesEveryRunningReplicaAndSkipsOneNotDeployed(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "rs1", "rspamd", map[string]string{"logging.inc": "level = info;"})
	host := fakeContainers(t, map[string]string{"suite-rspamd": "running", "suite-rspamd-2": "running"})
	ran := fakeCommands(t, "", "")

	c := rspamdReplicaConfig(root)
	c.adminURL = srv.URL
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"})

	if result.status != "succeeded" || !strings.HasSuffix(result.message, "applied and reloaded; also in suite-rspamd-2") {
		t.Fatalf("applyService = %+v; want succeeded in both running containers", result)
	}
	if strings.Contains(strings.Join(host.ran, "\n"), "suite-rspamd-3") {
		t.Fatalf("a replica that is not deployed was touched:\n%s", strings.Join(host.ran, "\n"))
	}
	for _, container := range []string{"suite-rspamd", "suite-rspamd-2"} {
		if want := "cp " + container + ":/etc/rspamd/local.d/logging.inc level = info;"; !slices.Contains(host.ran, want) {
			t.Fatalf("file not copied into %s; ran:\n%s", container, strings.Join(host.ran, "\n"))
		}
	}
	if want := map[string]string{"suite-rspamd": "suite-rspamd-1", "suite-rspamd-2": "suite-rspamd-2-1"}; !maps.Equal(result.containers, want) {
		t.Fatalf("containers = %v; want the ID of each container given the files", result.containers)
	}
	// Every container validates before any reloads.
	want := []string{
		"docker exec suite-rspamd rspamadm configtest", "docker exec suite-rspamd-2 rspamadm configtest",
		"docker exec suite-rspamd rspamadm control reload", "docker exec suite-rspamd-2 rspamadm control reload",
	}
	if strings.Join(*ran, "\n") != strings.Join(want, "\n") {
		t.Fatalf("steps:\n%s\nwant:\n%s", strings.Join(*ran, "\n"), strings.Join(want, "\n"))
	}
}

func TestApplyRejectedByAReplicaReloadsNothingAndRestoresEveryContainer(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "etc", "rspamd", "local.d")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "logging.inc"), []byte("level = warning;"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := manifestServer(t, "rs1", "rspamd", map[string]string{"logging.inc": "level = info;", "new.conf": "x = 1;"})
	host := fakeContainers(t, map[string]string{"suite-rspamd": "running", "suite-rspamd-2": "running", "suite-rspamd-3": "running"})
	// Each container holds what it had; the third was set up apart, by hand.
	for container, level := range map[string]string{"suite-rspamd": "warning", "suite-rspamd-2": "warning", "suite-rspamd-3": "error"} {
		host.files[container+":/etc/rspamd/local.d/logging.inc"] = "level = " + level + ";"
	}
	var ran []string
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		ran = append(ran, strings.Join(argv, " "))
		if argv[2] == "suite-rspamd-3" && argv[4] == "configtest" {
			return []byte("syntax error"), errors.New("exit status 1")
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })

	c := rspamdReplicaConfig(root)
	c.adminURL = srv.URL
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"})

	if result.status != "failed" || !strings.HasPrefix(result.message, "suite-rspamd-3: rspamadm failed") ||
		!strings.Contains(result.message, "previous config restored") {
		t.Fatalf("applyService = %+v; want failed naming the replica, with the previous config restored", result)
	}
	if joined := strings.Join(ran, "\n"); strings.Contains(joined, "reload") {
		t.Fatalf("a container was reloaded with config another rejected:\n%s", joined)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, "logging.inc")); string(data) != "level = warning;" {
		t.Fatalf("changed file not restored: %q", data)
	}
	want := map[string]string{
		"suite-rspamd:/etc/rspamd/local.d/logging.inc":   "level = warning;",
		"suite-rspamd-2:/etc/rspamd/local.d/logging.inc": "level = warning;",
		"suite-rspamd-3:/etc/rspamd/local.d/logging.inc": "level = error;",
	}
	if !maps.Equal(host.files, want) {
		t.Fatalf("container files = %v; want each container's own back, and new.conf gone", host.files)
	}
}

func TestRollbackGivesEachContainerTheTimeTheApplyGivesIt(t *testing.T) {
	srv := manifestServer(t, "rs1", "rspamd", map[string]string{"logging.inc": "level = info;"})
	host := fakeContainers(t, map[string]string{"suite-rspamd": "running", "suite-rspamd-2": "running", "suite-rspamd-3": "running"})
	for _, container := range []string{"suite-rspamd", "suite-rspamd-2", "suite-rspamd-3"} {
		host.files[container+":/etc/rspamd/local.d/logging.inc"] = "level = warning;"
	}
	// Putting a file back takes each container more than a third of the time
	// one has: three together take longer than one is given.
	previousTimeout := applyTargetTimeout
	applyTargetTimeout = 300 * time.Millisecond
	t.Cleanup(func() { applyTargetTimeout = previousTimeout })
	fake := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[1] == "cp" && strings.Contains(argv[2], "robin-agent-restore-") {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(150 * time.Millisecond):
			}
		}
		return fake(ctx, argv)
	}
	t.Cleanup(func() { runContainerCommand = fake })
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		if argv[2] == "suite-rspamd-3" && argv[4] == "configtest" {
			return []byte("syntax error"), errors.New("exit status 1")
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })

	c := rspamdReplicaConfig(t.TempDir())
	c.adminURL = srv.URL
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"})

	if result.status != "failed" || !strings.HasSuffix(result.message, "; previous config restored") {
		t.Fatalf("applyService = %+v; want failed with the previous config restored in every container", result)
	}
	for container, content := range host.files {
		if content != "level = warning;" {
			t.Fatalf("%s = %q; want its previous config back", container, content)
		}
	}
}

// clamavReplicaConfig is a ClamAV service with one replica, both in containers.
func clamavReplicaConfig(adminURL, root string) config {
	return config{adminURL: adminURL, managedRoot: root,
		execPrefix:   map[string]string{"cl1": "docker exec suite-clamav"},
		execReplicas: map[string][]string{"cl1": {"docker exec suite-clamav-2"}}}
}

// clamdReady records ClamAV's apply steps with the container commands, in
// the order they ran. A ready check in a container fails its given number of
// times after each restart of it, and answers otherwise.
func clamdReady(t *testing.T, host *containerHost, failsAfterRestart map[string]int) {
	t.Helper()
	clamdAnswers(t, host, func(container string, restarts, checks int) bool {
		return restarts == 0 || checks > failsAfterRestart[container]
	})
}

// clamdAnswers records ClamAV's apply steps with the container commands, and
// answers a ready check in a container when answers says so, given how many
// times it was restarted and how many checks it had since.
func clamdAnswers(t *testing.T, host *containerHost, answers func(container string, restarts, checks int) bool) {
	t.Helper()
	checks := map[string]int{}
	seen := map[string]int{}
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		host.ran = append(host.ran, strings.Join(argv, " "))
		if argv[3] == "sh" {
			container := argv[2]
			restarts := 0
			for _, step := range host.ran {
				if step == "restart "+container {
					restarts++
				}
			}
			if restarts != seen[container] {
				seen[container], checks[container] = restarts, 0
			}
			checks[container]++
			if !answers(container, restarts, checks[container]) {
				return []byte("ERROR: Could not connect to clamd"), errors.New("exit status 2")
			}
		}
		return nil, nil
	}
	shortReadyInterval(t)
	t.Cleanup(func() { runApplyCommand = previous })
}

// shortRestartTimeout makes a container that does not answer give up quickly.
func shortRestartTimeout(t *testing.T) {
	t.Helper()
	previous := restartTimeout
	restartTimeout = 50 * time.Millisecond
	t.Cleanup(func() { restartTimeout = previous })
}

// restartsIn lists the containers restarted, in order.
func restartsIn(host *containerHost) []string {
	var restarts []string
	for _, step := range host.ran {
		if container, ok := strings.CutPrefix(step, "restart "); ok {
			restarts = append(restarts, container)
		}
	}
	return restarts
}

func shortReadyInterval(t *testing.T) {
	t.Helper()
	previous := readyInterval
	readyInterval = time.Millisecond
	t.Cleanup(func() { readyInterval = previous })
}

func TestClamavApplyChecksEveryContainerThenRestartsEachOnceTheLastAnswers(t *testing.T) {
	// The config moves clamd to another port: each check asks where the
	// container's clamd listens at the time.
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "TCPSocket 3311", "freshclam.conf": "Checks 12"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	clamdReady(t, host, map[string]int{"suite-clamav": 2, "suite-clamav-2": 1})
	before, after := pingStep("TCPSocket 3310"), pingStep("TCPSocket 3311")

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "succeeded" || result.message != "2 file(s) applied; restarted suite-clamav, suite-clamav-2" {
		t.Fatalf("applyService = %+v; want succeeded, restarting both", result)
	}
	var steps []string
	for _, step := range host.ran {
		if !strings.HasPrefix(step, "cp ") {
			steps = append(steps, step)
		}
	}
	want := []string{
		"docker exec suite-clamav clamd --version", "docker exec suite-clamav-2 clamd --version",
		"docker exec suite-clamav freshclam --version", "docker exec suite-clamav-2 freshclam --version",
		// Each answers before its restart, and so does the other.
		"docker exec suite-clamav " + before, "docker exec suite-clamav-2 " + before,
		"restart suite-clamav",
		"docker exec suite-clamav " + after, "docker exec suite-clamav " + after, "docker exec suite-clamav " + after,
		"docker exec suite-clamav-2 " + before, "docker exec suite-clamav " + after,
		"restart suite-clamav-2",
		"docker exec suite-clamav-2 " + after, "docker exec suite-clamav-2 " + after,
	}
	if strings.Join(steps, "\n") != strings.Join(want, "\n") {
		t.Fatalf("steps:\n%s\nwant:\n%s", strings.Join(steps, "\n"), strings.Join(want, "\n"))
	}
}

func TestClamavApplyARejectedConfigSaysWhyAndRestartsNothing(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "NotifyClamd /etc/clamav/clamd.conf"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	previous := runApplyCommand
	runApplyCommand = func(_ context.Context, argv []string) ([]byte, error) {
		host.ran = append(host.ran, strings.Join(argv, " "))
		if argv[2] == "suite-clamav-2" && argv[3] == "clamd" {
			return []byte("ERROR: Parse error at line 1: Unknown option NotifyClamd\nERROR: Can't open/parse the config file /etc/clamav/clamd.conf\n"), errors.New("exit status 1")
		}
		return nil, nil
	}
	t.Cleanup(func() { runApplyCommand = previous })

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	want := "suite-clamav-2: clamd failed: exit status 1: ERROR: Parse error at line 1: Unknown option NotifyClamd / ERROR: Can't open/parse the config file /etc/clamav/clamd.conf; previous config restored"
	if result.status != "failed" || result.message != want {
		t.Fatalf("applyService = %+v; want %q", result, want)
	}
	for _, step := range host.ran {
		if strings.HasPrefix(step, "restart ") {
			t.Fatalf("restarted after a rejected config: %v", host.ran)
		}
	}
}

func TestCommandErrorAddsWhatACommandPrinted(t *testing.T) {
	err := errors.New("exit status 1")
	if got := commandError([]byte("\n  \n"), err); got != err {
		t.Fatalf("commandError without output = %v; want the error alone", got)
	}
	lines := commandError([]byte("ERROR: Parse error at line 1: Unknown option NotifyClamd\n\nERROR: Can't open/parse the config file\n"), err)
	if !errors.Is(lines, err) || lines.Error() != "exit status 1: ERROR: Parse error at line 1: Unknown option NotifyClamd / ERROR: Can't open/parse the config file" {
		t.Fatalf("commandError = %q", lines)
	}
	if long := commandError([]byte(strings.Repeat("é", 400)), err); long.Error() != "exit status 1: "+strings.Repeat("é", 300)+"..." {
		t.Fatalf("commandError = %q", long)
	}
	for printed, want := range map[string]string{
		`rspamadm: line 3: invalid value: password = "hunter2"`:          `rspamadm: line 3: invalid value: password = <redacted>`,
		"doveconf: Fatal: ssl_key_password=s3cret; is not allowed":       "doveconf: Fatal: ssl_key_password=<redacted>; is not allowed",
		"ERROR: Parse error at line 9: HTTPProxyPassword hunter2 hunter": "ERROR: Parse error at line 9: HTTPProxyPassword <redacted> hunter",
		"auth_token: 'abc def' rejected":                                 "auth_token: <redacted> rejected",
		"ERROR: Unknown option HTTPProxyPassword":                        "ERROR: Unknown option HTTPProxyPassword",
	} {
		if got := commandError([]byte(printed), err).Error(); got != "exit status 1: "+want {
			t.Errorf("commandError(%q) = %q; want %q", printed, got, want)
		}
	}
}

// pingStep is ClamAV's ready check for a clamd.conf as the fakes record it.
func pingStep(conf string) string {
	return strings.Join(pingClamd([]byte(conf)), " ")
}

func TestClamdPingAsksClamdOnEveryAddressItListensOnInItsContainer(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	allowProgram(t, "sh")
	dir := t.TempDir()
	log := filepath.Join(dir, "pings")
	// clamdscan answers unless asked at 203.0.113.9, and records where it was
	// asked: the local socket, or the TCP address of the config it was given.
	fake := `#!/bin/sh
for arg; do case $arg in --config-file=*) where=$(tr '\n' ' ' < "${arg#--config-file=}");; esac; done
case $where in LocalSocket*) where=local;; esac
echo $where >> "$PINGS"
case $where in *203.0.113.9*) echo "ERROR: Could not connect to clamd on 203.0.113.9: Address not available"; exit 2;; esac
echo PONG`
	if err := os.WriteFile(filepath.Join(dir, "clamdscan"), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	// ping pings as the agent does for a config it knows, and as it does from
	// the clamd.conf in the container, and wants both to ask the same. The
	// container listens on the addresses given as /proc/net/tcp and tcp6 show
	// them: hex, each word's bytes in reverse.
	ping := func(conf string, tcp, tcp6 []string) (string, error) {
		t.Helper()
		net := filepath.Join(dir, "net")
		if err := os.MkdirAll(net, 0o755); err != nil {
			t.Fatal(err)
		}
		for name, listeners := range map[string][]string{"tcp": tcp, "tcp6": tcp6} {
			lines := []string{"  sl  local_address rem_address   st tx_queue rx_queue"}
			for i, l := range listeners {
				lines = append(lines, fmt.Sprintf("   %d: %s 00000000:0000 0A 00000000:00000000 00:00000000 00000000   100        0 1 1", i, l))
			}
			lines = append(lines, fmt.Sprintf("   %d: 0100007F:0CEE 0100007F:9C40 01 00000000:00000000 00:00000000 00000000   100        0 1 1", len(listeners)))
			if err := os.WriteFile(filepath.Join(net, name), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		run := func(argv []string) (string, error) {
			_ = os.Remove(log)
			cmd := newProcess(context.Background(), argv[0], argv[1:]...)
			cmd.Env = append(os.Environ(), "PATH="+dir+string(os.PathListSeparator)+os.Getenv("PATH"), "PINGS="+filepath.ToSlash(log), "PROC_NET="+filepath.ToSlash(net))
			out, err := cmd.CombinedOutput()
			pings, _ := os.ReadFile(log)
			if err != nil {
				err = commandError(out, err)
			}
			return strings.TrimSpace(string(pings)), err
		}
		path := filepath.Join(dir, "clamd.conf")
		if err := os.WriteFile(path, []byte(conf), 0o644); err != nil {
			t.Fatal(err)
		}
		fromFile := pingClamd(nil)
		fromFile[len(fromFile)-1] = filepath.ToSlash(path)
		pings, err := run(pingClamd([]byte(conf)))
		if filePings, fileErr := run(fromFile); filePings != pings || fmt.Sprint(fileErr) != fmt.Sprint(err) {
			t.Fatalf("for %q: from the file pings %q, %v; from the config %q, %v", conf, filePings, fileErr, pings, err)
		}
		return pings, err
	}
	const (
		anyIPv4   = "00000000:0CEE"                         // 0.0.0.0:3310
		loopback  = "0100007F:0CEE"                         // 127.0.0.1:3310
		replica   = "180014AC:0CEE"                         // 172.20.0.24:3310
		docNet    = "010200C0:0CEE"                         // 192.0.2.1:3310
		down      = "097100CB:0CEE"                         // 203.0.113.9:3310
		otherPort = "0B00007F:B379"                         // 127.0.0.11:45945
		anyIPv6   = "00000000000000000000000000000000:0CEE" // [::]:3310
		docNet6   = "B80D0120000000000000000001000000:0CEE" // [2001:db8::1]:3310
	)

	if pings, err := ping("LocalSocket /tmp/clamd.sock\n#TCPSocket 1\nTCPSocket 3310\nTCPSocket 9999\n", []string{anyIPv4, otherPort}, nil); err != nil ||
		pings != "local\nTCPSocket 3310 TCPAddr 127.0.0.1" {
		t.Fatalf("listening on every address: pings %q, %v; want the local socket and 127.0.0.1 at the first TCPSocket", pings, err)
	}
	if pings, err := ping("LocalSocket /tmp/clamd.sock\n", nil, nil); err != nil || pings != "local" {
		t.Fatalf("without TCP: pings %q, %v; want the local socket alone", pings, err)
	}
	if pings, err := ping("TCPSocket 3310\nTCPAddr 127.0.0.1\nTCPAddr 192.0.2.1\n", []string{loopback, docNet}, nil); err != nil ||
		pings != "TCPSocket 3310 TCPAddr 127.0.0.1\nTCPSocket 3310 TCPAddr 192.0.2.1" {
		t.Fatalf("listening on two addresses: pings %q, %v; want each asked", pings, err)
	}
	if pings, err := ping("TCPSocket 3310\n", []string{anyIPv4}, []string{anyIPv6, docNet6}); err != nil ||
		pings != "TCPSocket 3310 TCPAddr 127.0.0.1\nTCPSocket 3310 TCPAddr ::1\nTCPSocket 3310 TCPAddr 2001:0DB8:0000:0000:0000:0000:0000:0001" {
		t.Fatalf("listening on IPv6 too: pings %q, %v; want each asked", pings, err)
	}
	// A name such as a shared alias answers from another container, so only
	// the container's own listeners are asked.
	if pings, err := ping("TCPSocket 3310\nTCPAddr antivirus-backend\n", []string{otherPort}, nil); err == nil ||
		!strings.HasSuffix(err.Error(), "clamd listens on TCP port 3310 on 0 of 1 address(es) in this container") || pings != "" {
		t.Fatalf("not listening in this container: pings %q, %v; want it refused, asking no one", pings, err)
	}
	if pings, err := ping("TCPSocket 3310\nTCPAddr antivirus-backend\n", []string{replica}, nil); err != nil || pings != "TCPSocket 3310 TCPAddr 172.20.0.24" {
		t.Fatalf("listening on the alias's address in this container: pings %q, %v; want that address asked", pings, err)
	}
	if pings, err := ping("LocalSocket /tmp/clamd.sock\nTCPSocket 3310\nTCPAddr 203.0.113.9\nTCPAddr 127.0.0.1\n", []string{loopback}, nil); err == nil ||
		!strings.HasSuffix(err.Error(), "PONG / clamd listens on TCP port 3310 on 1 of 2 address(es) in this container") || pings != "local" {
		t.Fatalf("one address not bound: pings %q, %v; want it refused", pings, err)
	}
	// An address that answers after one that does not leaves clamd not ready.
	pings, err := ping("LocalSocket /tmp/clamd.sock\nTCPSocket 3310\nTCPAddr 203.0.113.9\nTCPAddr 127.0.0.1\n", []string{down, loopback}, nil)
	if err == nil || !strings.HasSuffix(err.Error(), "PONG / ERROR: Could not connect to clamd on 203.0.113.9: Address not available") ||
		pings != "local\nTCPSocket 3310 TCPAddr 203.0.113.9" {
		t.Fatalf("one address down: pings %q, %v; want the one down reported", pings, err)
	}
	if pings, err := ping("MaxThreads 4\n", nil, nil); err == nil || !strings.HasSuffix(err.Error(), "clamd.conf has no LocalSocket or TCPSocket") || pings != "" {
		t.Fatalf("no listener: pings %q, %v; want it refused", pings, err)
	}
}

func TestClamavApplyThatDoesNotStartRestoresTheImageConfigAndStartsOnItAgain(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 400"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	// The agent never staged clamd.conf: each container has the image's.
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	// The replica's clamd starts only on the image's config.
	clamdAnswers(t, host, func(container string, restarts, _ int) bool {
		return container != "suite-clamav-2" || restarts == 0 || host.files["suite-clamav-2:/etc/clamav/clamd.conf"] == "TCPSocket 3310"
	})
	shortRestartTimeout(t)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !result.restartFailed ||
		!strings.HasPrefix(result.message, "suite-clamav-2: no answer after a restart: none within 50ms: exit status 2: ERROR: Could not connect to clamd") ||
		!strings.HasSuffix(result.message, "previous config restored; restarted suite-clamav-2, suite-clamav on it") {
		t.Fatalf("applyService = %+v; want failed, with both containers back on the previous config", result)
	}
	for _, container := range []string{"suite-clamav", "suite-clamav-2"} {
		if got := host.files[container+":/etc/clamav/clamd.conf"]; got != "TCPSocket 3310" {
			t.Fatalf("%s clamd.conf = %q; want the image's back, not deleted", container, got)
		}
	}
	// The replica, which does not answer, goes first: the primary answers
	// on the new config until the replica answers again.
	if restarts := restartsIn(host); !slices.Equal(restarts, []string{"suite-clamav", "suite-clamav-2", "suite-clamav-2", "suite-clamav"}) {
		t.Fatalf("restarts = %q; want each container on the new config, then the replica and the primary again", restarts)
	}
	// Back on the previous config, each is asked where that config has it
	// listen.
	if last := host.ran[len(host.ran)-1]; last != "docker exec suite-clamav "+pingStep("TCPSocket 3310") {
		t.Fatalf("last step %q; want the primary pinged where its restored config listens", last)
	}
}

func TestClamavRestartsNoMoreWhenTheContainerThatFailedDoesNotAnswerOnThePreviousConfig(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	// The replica does not come back after a restart, whatever its config.
	clamdAnswers(t, host, func(container string, restarts, _ int) bool { return container != "suite-clamav-2" || restarts == 0 })
	shortRestartTimeout(t)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !strings.HasSuffix(result.message, "; suite-clamav left running the new config") ||
		!strings.Contains(result.message, "could not restart suite-clamav-2 (no answer after a restart") {
		t.Fatalf("applyService = %+v; want failed, leaving the primary answering", result)
	}
	if restarts := restartsIn(host); !slices.Equal(restarts, []string{"suite-clamav", "suite-clamav-2", "suite-clamav-2"}) {
		t.Fatalf("restarts = %q; want the primary left alone once the replica does not come back", restarts)
	}
}

func TestClamavLeavesAContainerThatDoesNotAnswerYetUnrestarted(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running"})
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	// Still fetching its first signatures.
	clamdAnswers(t, host, func(string, int, int) bool { return false })
	shortRestartTimeout(t)

	c := clamavReplicaConfig(srv.URL, t.TempDir())
	c.execReplicas = nil
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !result.restartFailed || !strings.HasPrefix(result.message, "suite-clamav: not restarted, as it does not answer yet: none within 50ms") {
		t.Fatalf("applyService = %+v; want failed without a restart", result)
	}
	if restarts := restartsIn(host); len(restarts) != 0 {
		t.Fatalf("restarts = %q; want none", restarts)
	}
	if got := host.files["suite-clamav:/etc/clamav/clamd.conf"]; got != "TCPSocket 3310" {
		t.Fatalf("clamd.conf = %q; want the previous one back", got)
	}
}

func TestClamavRestartsNoContainerWhileNoOtherAnswers(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	clamdAnswers(t, host, func(container string, _, _ int) bool { return container == "suite-clamav" })
	shortRestartTimeout(t)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !strings.HasPrefix(result.message, "suite-clamav: not restarted, as no other container answers (suite-clamav-2: exit status 2") {
		t.Fatalf("applyService = %+v; want failed, the only container answering left alone", result)
	}
	if restarts := restartsIn(host); len(restarts) != 0 {
		t.Fatalf("restarts = %q; want none", restarts)
	}
}

func TestClamavDoesNotRestartAContainerWhoseConfigCouldNotBePutBack(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 400"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "TCPSocket 3310"
	clamdAnswers(t, host, func(container string, restarts, _ int) bool {
		return container != "suite-clamav-2" || restarts == 0 || host.files["suite-clamav-2:/etc/clamav/clamd.conf"] == "TCPSocket 3310"
	})
	shortRestartTimeout(t)
	// Putting the primary's file back fails.
	copyIn := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[1] == "cp" && argv[3] == "suite-clamav:/etc/clamav/clamd.conf" && slices.Contains(restartsIn(host), "suite-clamav-2") {
			return []byte("Error response from daemon: disk full"), errors.New("exit status 1")
		}
		return copyIn(ctx, argv)
	}

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !strings.Contains(result.message, "suite-clamav not restarted, as its previous config is not all back") {
		t.Fatalf("applyService = %+v; want the primary left running", result)
	}
	if restarts := restartsIn(host); !slices.Equal(restarts, []string{"suite-clamav", "suite-clamav-2", "suite-clamav-2"}) {
		t.Fatalf("restarts = %q; want the primary restarted only on the new config", restarts)
	}
}

func TestClamavStopsRestartingWhenTheAgentStops(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	clamdAnswers(t, host, func(container string, restarts, _ int) bool { return container != "suite-clamav-2" || restarts == 0 })
	shortRestartTimeout(t)
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	restart := runContainerCommand
	runContainerCommand = func(ctx context.Context, argv []string) ([]byte, error) {
		if argv[1] == "restart" && argv[2] == "suite-clamav-2" {
			stop()
		}
		return restart(ctx, argv)
	}

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(ctx, srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "failed" || !strings.HasSuffix(result.message, "previous config restored; the agent stopped before restarting suite-clamav-2, suite-clamav") {
		t.Fatalf("applyService = %+v; want no restarts once the agent stops", result)
	}
	if restarts := restartsIn(host); !slices.Equal(restarts, []string{"suite-clamav", "suite-clamav-2"}) {
		t.Fatalf("restarts = %q", restarts)
	}
}

func TestApplyGivesAStoppedReplicaTheFilesWithoutRunningAnythingInIt(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "stopped"})
	clamdReady(t, host, nil)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "succeeded" || result.message != "1 file(s) applied; restarted suite-clamav, the only one running, so clamav did not answer while it restarted; run a replica to keep it answering; also in suite-clamav-2 (stopped)" {
		t.Fatalf("applyService = %+v; want succeeded, naming the stopped replica", result)
	}
	// It starts on the files it has.
	if result.containers["suite-clamav-2"] != "suite-clamav-2-1" {
		t.Fatalf("containers = %v; want the stopped replica recorded", result.containers)
	}
	if host.files["suite-clamav-2:/etc/clamav/clamd.conf"] != "MaxThreads 4" {
		t.Fatalf("stopped replica did not get the file; ran:\n%s", strings.Join(host.ran, "\n"))
	}
	for _, step := range host.ran {
		if strings.Contains(step, "suite-clamav-2") && !strings.HasPrefix(step, "cp ") {
			t.Fatalf("ran %q in the stopped replica", step)
		}
	}
}

func TestApplyGivesARecreatedContainerItsConfigAgainAndRestartsOnlyIt(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	host.ids["suite-clamav-2"] = "suite-clamav-2-new"
	// The primary has the config; the recreated replica is on its image's.
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "MaxThreads 4"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "MaxThreads 1"
	clamdReady(t, host, nil)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"},
		AppliedContainers: map[string]map[string]string{"cl1": {"suite-clamav": "suite-clamav-1", "suite-clamav-2": "suite-clamav-2-1"}}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "succeeded" || result.message != "1 file(s) applied; restarted suite-clamav-2; suite-clamav-2 recreated since the last apply" {
		t.Fatalf("applyService = %+v; want the recreated replica given the config and restarted", result)
	}
	if host.files["suite-clamav-2:/etc/clamav/clamd.conf"] != "MaxThreads 4" || slices.Contains(host.ran, "restart suite-clamav") {
		t.Fatalf("want only the recreated container restarted; ran:\n%s", strings.Join(host.ran, "\n"))
	}
	if result.containers["suite-clamav-2"] != "suite-clamav-2-new" {
		t.Fatalf("containers = %v; want the new container's ID recorded", result.containers)
	}
}

func TestClamavApplyRestartsNoContainerThatHasTheConfigAlready(t *testing.T) {
	// A new manifest whose clamd.conf each container has already, such as
	// one that changes only how the server stores it.
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	host.files["suite-clamav:/etc/clamav/clamd.conf"] = "MaxThreads 4"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "MaxThreads 4"
	clamdReady(t, host, nil)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "older"}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "succeeded" || result.message != "1 file(s) applied; every running container had them already, so none restarted; also in suite-clamav-2" {
		t.Fatalf("applyService = %+v; want nothing restarted", result)
	}
	if restarts := restartsIn(host); len(restarts) != 0 {
		t.Fatalf("restarted %v; want none", restarts)
	}
}

func TestApplyNamesEveryReplicaItReachedWhenThePrimaryIsDown(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "stopped", "suite-clamav-2": "running", "suite-clamav-3": "running"})
	host.ids["suite-clamav-3"] = "suite-clamav-3-new"
	host.files["suite-clamav-2:/etc/clamav/clamd.conf"] = "MaxThreads 4"
	clamdReady(t, host, nil)
	c := clamavReplicaConfig(srv.URL, t.TempDir())
	c.execReplicas["cl1"] = append(c.execReplicas["cl1"], "docker exec suite-clamav-3")

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"},
		AppliedContainers: map[string]map[string]string{"cl1": {"suite-clamav": "suite-clamav-1", "suite-clamav-2": "suite-clamav-2-1", "suite-clamav-3": "suite-clamav-3-1"}}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	want := "1 file(s) applied; restarted suite-clamav-3; also in suite-clamav-2; suite-clamav-3 recreated since the last apply"
	if result.status != "succeeded" || result.message != want {
		t.Fatalf("applyService = %+v; want %q", result, want)
	}
}

func TestApplyLeavesAnAppliedConfigAloneWhileItsContainersStay(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "stopped"})
	clamdReady(t, host, nil)

	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"},
		AppliedContainers: map[string]map[string]string{"cl1": {"suite-clamav": "suite-clamav-1", "suite-clamav-2": "suite-clamav-2-1"}}}
	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "" || len(host.ran) != 0 {
		t.Fatalf("applyService = %+v, ran %q; want nothing done", result, host.ran)
	}
}

func TestApplyWaitsForAContainerThatIsDownWhileItsConfigIsUnchanged(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "stopped"})
	host.ids = map[string]string{"suite-clamav": "suite-clamav-new", "suite-clamav-2": "suite-clamav-2-new"}
	clamdReady(t, host, nil)
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"},
		AppliedContainers: map[string]map[string]string{"cl1": {"suite-clamav": "suite-clamav-1", "suite-clamav-2": "suite-clamav-2-1"}}}
	c := clamavReplicaConfig(srv.URL, t.TempDir())

	// Both down, one stopped and one gone, though both were recreated.
	if result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"}); result.status != "" {
		t.Fatalf("applyService = %+v; want nothing to report while they are down", result)
	}
	// The replica runs again; the primary is still down.
	host.states["suite-clamav-2"] = "running"
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})
	if result.status != "succeeded" || result.message != "1 file(s) applied; restarted suite-clamav-2, the only one running, so clamav did not answer while it restarted; run a replica to keep it answering; suite-clamav-2 recreated since the last apply" {
		t.Fatalf("applyService = %+v; want the running replica given its config", result)
	}
	if _, ok := host.files["suite-clamav:/etc/clamav/clamd.conf"]; ok {
		t.Fatalf("files went into the stopped primary: %v", host.ran)
	}
	// The stopped primary keeps its record, and is given the config only if
	// it comes back recreated.
	if result.containers["suite-clamav"] != "suite-clamav-1" || result.containers["suite-clamav-2"] != "suite-clamav-2-new" {
		t.Fatalf("containers = %v; want the stopped primary's ID kept", result.containers)
	}
}

func TestApplyReportsNoFailureWhileTheContainerRuntimeDoesNotAnswerForAnAppliedConfig(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	previous := runContainerCommand
	runContainerCommand = func(context.Context, []string) ([]byte, error) {
		return []byte("Cannot connect to the Docker daemon"), errors.New("exit status 1")
	}
	t.Cleanup(func() { runContainerCommand = previous })
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"},
		AppliedContainers: map[string]map[string]string{"cl1": {"suite-clamav": "suite-clamav-1", "suite-clamav-2": "suite-clamav-2-1"}}}

	if result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"}); result.status != "" {
		t.Fatalf("applyService = %+v; want nothing to report for a config already applied", result)
	}
}

func TestApplyGivesContainersTheAgentHasNoRecordOfTheConfigAgain(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-clamav-2": "running"})
	clamdReady(t, host, nil)
	// Applied by an agent that kept no container IDs.
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{"cl1": "m"}}

	result := applyService(context.Background(), srv.Client(), clamavReplicaConfig(srv.URL, t.TempDir()), s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})
	if result.status != "succeeded" || result.message != "1 file(s) applied; restarted suite-clamav, suite-clamav-2; given again to suite-clamav, suite-clamav-2, which this agent had no record of" {
		t.Fatalf("applyService = %+v", result)
	}
}

func TestApplyDoesNotRecordAStoppedReplicaThatMissedMainCfChanges(t *testing.T) {
	root := t.TempDir()
	srv := postfixServer(t, map[string]string{"robin-tls.cf": "smtpd_tls_security_level = encrypt\n"})
	fakeContainers(t, map[string]string{"suite-postfix": "running", "suite-postfix-2": "stopped"})
	ran := fakeCommands(t, "", "")
	c := config{adminURL: srv.URL, managedRoot: root,
		execPrefix:   map[string]string{"pf1": "docker exec suite-postfix"},
		execReplicas: map[string][]string{"pf1": {"docker exec suite-postfix-2"}}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "pf1", ServiceType: "postfix"})
	if result.status != "succeeded" || !strings.Contains(strings.Join(*ran, "\n"), "postconf -e smtpd_tls_security_level=encrypt") {
		t.Fatalf("applyService = %+v; ran %q", result, *ran)
	}
	if _, ok := result.containers["suite-postfix-2"]; ok || result.containers["suite-postfix"] != "suite-postfix-1" {
		t.Fatalf("containers = %v; want the stopped replica left unrecorded, so it gets postconf once it runs", result.containers)
	}
}

func TestContainerCommandsAreCutOffWhenTheRuntimeHangs(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	allowProgram(t, "sh")
	previous := containerCommandTimeout
	containerCommandTimeout = 100 * time.Millisecond
	t.Cleanup(func() { containerCommandTimeout = previous })
	started := time.Now()
	if _, err := runContainerCommand(context.Background(), []string{"sh", "-c", "sleep 10"}); err == nil {
		t.Fatal("a command that hangs returned no error")
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("took %s; want it cut off", took)
	}
}

func TestApplyOnlyStagesEveryServiceButThoseListedToApply(t *testing.T) {
	root := t.TempDir()
	clamav := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running", "suite-rspamd": "running"})
	clamdReady(t, host, nil)
	c := config{adminURL: clamav.URL, managedRoot: root, applyOnly: true, applyServices: map[string]bool{"cl1": true},
		execPrefix: map[string]string{"cl1": "docker exec suite-clamav", "rs1": "docker exec suite-rspamd"}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}

	if result := applyService(context.Background(), clamav.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"}); result.message != "1 file(s) applied; restarted suite-clamav, the only one running, so clamav did not answer while it restarted; run a replica to keep it answering" {
		t.Fatalf("listed service: %+v; want it applied", result)
	}
	rspamd := manifestServer(t, "rs1", "rspamd", map[string]string{"logging.inc": "level = info;"})
	c.adminURL = rspamd.URL
	host.ran = nil
	if result := applyService(context.Background(), rspamd.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"}); !strings.Contains(result.message, "staged under /etc/rspamd/local.d") || len(host.ran) != 0 {
		t.Fatalf("other service: %+v, ran %q; want it only staged", result, host.ran)
	}
	reports := serviceReports(c, []ownedService{{ServiceID: "cl1"}, {ServiceID: "rs1"}}, func(string, string) bool { return false })
	if reports["cl1"].ApplyOnly || !reports["rs1"].ApplyOnly {
		t.Fatalf("reports = %+v; want only rs1 reported apply-only", reports)
	}
}

func TestApplyStopsBeforeChangingAnythingWhenAContainerCannotBeChecked(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "rs1", "rspamd", map[string]string{"logging.inc": "level = info;"})
	previous := runContainerCommand
	var ran []string
	runContainerCommand = func(_ context.Context, argv []string) ([]byte, error) {
		ran = append(ran, strings.Join(argv, " "))
		return []byte("Cannot connect to the Docker daemon"), errors.New("exit status 1")
	}
	t.Cleanup(func() { runContainerCommand = previous })

	c := rspamdReplicaConfig(root)
	c.adminURL = srv.URL
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "rs1", ServiceType: "rspamd"})

	if result.status != "failed" || !strings.Contains(result.message, "inspect suite-rspamd: ") {
		t.Fatalf("applyService = %+v; want failed checking the container", result)
	}
	if len(ran) != 1 {
		t.Fatalf("container commands after the failed check: %q", ran)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "rspamd", "local.d", "logging.inc")); !os.IsNotExist(err) {
		t.Fatalf("file written although the apply stopped: %v", err)
	}
}

func TestFileMissingTellsAMissingFileFromAMissingContainer(t *testing.T) {
	for out, missing := range map[string]bool{
		"Error response from daemon: Could not find the file /etc/clamav/clamd.conf in container suite-clamav": true,
		"Error: No such container:path: suite-clamav:/etc/clamav/clamd.conf":                                   true,
		"Error: copying from container: stat /etc/clamav/clamd.conf: no such file or directory":                true,
		"Error response from daemon: No such container: suite-clamav":                                          false,
		"permission denied while trying to connect to the Docker daemon socket":                                false,
	} {
		if got := fileMissing([]byte(out)); got != missing {
			t.Errorf("fileMissing(%q) = %v, want %v", out, got, missing)
		}
	}
}

func TestAFailedRestartWaitsLongerEachTimeBeforeTheSameConfigIsTriedAgain(t *testing.T) {
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav": "running"})
	answering := false
	clamdAnswers(t, host, func(string, int, int) bool { return answering })
	shortRestartTimeout(t)
	c := clamavReplicaConfig(srv.URL, t.TempDir())
	c.execReplicas = nil
	c.statePath = filepath.Join(t.TempDir(), "state.json")
	services := []ownedService{{ServiceID: "cl1", ServiceType: "clamav", CollectConfig: true}}
	// A wait after another config does not hold this one back.
	s := state{AgentID: "a1", Credential: "cred", RestartBackoff: map[string]restartBackoff{"cl1": {Sha: "old", Wait: time.Hour, Until: time.Now().Add(time.Hour)}}}

	syncConfig(context.Background(), srv.Client(), c, &s, services)
	if b := s.RestartBackoff["cl1"]; b.Sha != "m" || b.Wait != restartRetryMin || time.Until(b.Until) <= restartRetryMin-time.Minute {
		t.Fatalf("backoff = %+v; want %s for the config", b, restartRetryMin)
	}
	tried := len(host.ran)
	syncConfig(context.Background(), srv.Client(), c, &s, services)
	if len(host.ran) != tried {
		t.Fatalf("tried again within the wait: %q", host.ran[tried:])
	}

	s.RestartBackoff["cl1"] = restartBackoff{Sha: "m", Wait: restartRetryMin, Until: time.Now().Add(-time.Second)}
	syncConfig(context.Background(), srv.Client(), c, &s, services)
	if len(host.ran) == tried || s.RestartBackoff["cl1"].Wait != 2*restartRetryMin {
		t.Fatalf("backoff = %+v after %d more steps; want tried again, then twice the wait", s.RestartBackoff["cl1"], len(host.ran)-tried)
	}
	s.RestartBackoff["cl1"] = restartBackoff{Sha: "m", Wait: restartRetryMax, Until: time.Now().Add(-time.Second)}
	syncConfig(context.Background(), srv.Client(), c, &s, services)
	if s.RestartBackoff["cl1"].Wait != restartRetryMax {
		t.Fatalf("wait = %s; want no more than %s", s.RestartBackoff["cl1"].Wait, restartRetryMax)
	}

	answering = true
	s.RestartBackoff["cl1"] = restartBackoff{Sha: "m", Wait: restartRetryMax, Until: time.Now().Add(-time.Second)}
	syncConfig(context.Background(), srv.Client(), c, &s, services)
	if _, waiting := s.RestartBackoff["cl1"]; waiting || s.LastApplied["cl1"] != "m" {
		t.Fatalf("state = %+v; want applied, with no wait left", s)
	}
	saved, ok := loadState(c.statePath)
	if !ok || saved.LastApplied["cl1"] != "m" || len(saved.RestartBackoff) != 0 {
		t.Fatalf("saved state = %+v", saved)
	}
}
