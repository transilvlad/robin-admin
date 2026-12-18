package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// postfixServer serves a manifest of .cf files with the given contents.
func postfixServer(t *testing.T, files map[string]string) *httptest.Server {
	return manifestServer(t, "pf1", "postfix", files)
}

// manifestServer serves one service's manifest of text files.
func manifestServer(t *testing.T, serviceID, serviceType string, files map[string]string) *httptest.Server {
	t.Helper()
	base := "/api/fleet/agent/services/" + serviceID
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == base+"/manifest" {
			var entries []string
			for name := range files {
				entries = append(entries, `{"fileName":"`+name+`","payloadKind":"text"}`)
			}
			_, _ = w.Write([]byte(`{"success":true,"data":{"serviceId":"` + serviceID + `","serviceType":"` + serviceType + `","sha256":"m","files":[` + strings.Join(entries, ",") + `]}}`))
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
// "running" or "stopped"; any other does not. Each has files, keyed
// "<container>:<path>": cp in and out, and exec rm, act on them. Every command
// but inspect is recorded in ran, a cp in as "cp <container>:<path> <content>".
type containerHost struct {
	states map[string]string
	files  map[string]string
	ran    []string
}

func fakeContainers(t *testing.T, states map[string]string) *containerHost {
	t.Helper()
	host := &containerHost{states: states, files: map[string]string{}}
	previous := runContainerCommand
	runContainerCommand = func(_ context.Context, argv []string) ([]byte, error) {
		switch argv[1] {
		case "inspect":
			container := argv[len(argv)-1]
			state, ok := host.states[container]
			if !ok {
				return []byte("Error: No such container: " + container), errors.New("exit status 1")
			}
			return []byte(strconv.FormatBool(state == "running") + "\n"), nil
		case "cp":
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
			host.ran = append(host.ran, "cp "+argv[3]+" "+strings.TrimSpace(string(content)))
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
	host := fakeContainers(t, map[string]string{"suite-rspamd-2": "running"})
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
	host := fakeContainers(t, map[string]string{"suite-rspamd-2": "running", "suite-rspamd-3": "running"})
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

func TestApplyGivesAStoppedReplicaTheFilesWithoutRunningAnythingInIt(t *testing.T) {
	root := t.TempDir()
	srv := manifestServer(t, "cl1", "clamav", map[string]string{"clamd.conf": "MaxThreads 4"})
	host := fakeContainers(t, map[string]string{"suite-clamav-2": "stopped"})
	ran := fakeCommands(t, "", "")

	c := config{adminURL: srv.URL, managedRoot: root,
		execPrefix:   map[string]string{"cl1": "docker exec suite-clamav"},
		execReplicas: map[string][]string{"cl1": {"docker exec suite-clamav-2"}}}
	s := state{AgentID: "a1", Credential: "cred", LastApplied: map[string]string{}}
	result := applyService(context.Background(), srv.Client(), c, s, ownedService{ServiceID: "cl1", ServiceType: "clamav"})

	if result.status != "succeeded" || !strings.HasSuffix(result.message, "restart clamav to load them; also in suite-clamav-2 (stopped)") {
		t.Fatalf("applyService = %+v; want succeeded, naming the stopped replica", result)
	}
	if !slices.Contains(host.ran, "cp suite-clamav-2:/etc/clamav/clamd.conf MaxThreads 4") {
		t.Fatalf("stopped replica did not get the file; ran:\n%s", strings.Join(host.ran, "\n"))
	}
	if len(*ran) != 0 {
		t.Fatalf("clamav has no validate or reload step, yet ran: %q", *ran)
	}
}

func TestApplyStopsBeforeChangingAnythingWhenAReplicaCannotBeChecked(t *testing.T) {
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

	if result.status != "failed" || !strings.Contains(result.message, "inspect suite-rspamd-2") {
		t.Fatalf("applyService = %+v; want failed checking the replica", result)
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
