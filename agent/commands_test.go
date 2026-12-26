package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCommandExecutionHelper(t *testing.T) {
	if os.Getenv("ROBIN_TEST_COMMAND_HELPER") != "1" {
		return
	}
	switch os.Args[len(os.Args)-1] {
	case "sleep":
		time.Sleep(9 * time.Second)
	case "stall":
		time.Sleep(30 * time.Second)
	case "short-sleep":
		time.Sleep(300 * time.Millisecond)
		os.Exit(0)
	case "stderr-overflow":
		_, _ = os.Stderr.Write([]byte(strings.Repeat("x", commandMaxOutput+1)))
		os.Exit(0)
	case "fail":
		_, _ = os.Stderr.Write([]byte("fixture-secret"))
		os.Exit(1)
	case "child":
		time.Sleep(3 * time.Second)
	case "orphan":
		child := newProcess(context.Background(), os.Args[0], "-test.run=^TestCommandExecutionHelper$", "--", "child")
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		os.Exit(0)
	case "overflow":
		_, _ = os.Stdout.Write([]byte(strings.Repeat("x", commandMaxOutput+1)))
		os.Exit(0)
	case "at-limit":
		_, _ = os.Stdout.Write([]byte(strings.Repeat("x", commandMaxOutput)))
		os.Exit(0)
	case "reload":
		// The word before the step names the target, as an exec prefix would.
		target := os.Args[len(os.Args)-2]
		if target == "broken" {
			_, _ = os.Stdout.Write([]byte("config error"))
			os.Exit(1)
		}
		// No line break, as from some reload commands.
		_, _ = os.Stdout.Write([]byte(target + " reloaded"))
		os.Exit(0)
	case "cancelled-pipes":
		child := newProcess(context.Background(), os.Args[0], "-test.run=^TestCommandExecutionHelper$", "--", "child")
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		if err := child.Start(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Second)
	}
}

func commandExecutionFixture(t *testing.T, modes ...string) agentCommand {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROBIN_TEST_COMMAND_HELPER", "1")
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	const action = "test.execution"
	commandSpecs[action] = commandSpec{"postfix", func(map[string]any) ([][]string, error) {
		var steps [][]string
		for _, mode := range modes {
			steps = append(steps, []string{executable, "-test.run=^TestCommandExecutionHelper$", "--", mode})
		}
		return steps, nil
	}}
	t.Cleanup(func() { delete(commandSpecs, action) })
	return agentCommand{ServiceType: "postfix", Action: action}
}

func TestCommandSharesTimeoutAcrossSteps(t *testing.T) {
	cmd := commandExecutionFixture(t, "sleep", "sleep")
	started := time.Now()
	_, err := runCommand(context.Background(), config{}, cmd)
	if err == nil {
		t.Fatal("steps exceeding the total execution budget must fail")
	}
	if elapsed := time.Since(started); elapsed > commandTimeout+2*time.Second {
		t.Fatalf("steps exceeded the shared timeout: %s", elapsed)
	}
}

func TestCommandBoundsInheritedOutputPipes(t *testing.T) {
	cmd := commandExecutionFixture(t, "orphan")
	started := time.Now()
	_, err := runCommand(context.Background(), config{}, cmd)
	if err == nil {
		t.Fatal("unclosed output must fail, not return partial success")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("wait for inherited pipes exceeded its bound: %s", elapsed)
	}
}

func TestCommandRejectsOversizedOutput(t *testing.T) {
	cmd := commandExecutionFixture(t, "overflow")
	output, err := runCommand(context.Background(), config{}, cmd)
	if err == nil || !strings.Contains(err.Error(), "output exceeds") {
		t.Fatalf("oversized output must fail explicitly, got output bytes=%d error=%v", len(output), err)
	}
	if output != "" {
		t.Fatal("oversized command must not return truncated successful output")
	}
}

func TestCommandAcceptsOutputAtTheLimit(t *testing.T) {
	cmd := commandExecutionFixture(t, "at-limit")
	output, err := runCommand(context.Background(), config{}, cmd)
	if err != nil || len(output) != commandMaxOutput {
		t.Fatalf("exact-limit output must succeed: bytes=%d error=%v", len(output), err)
	}
}

func TestCommandBoundsCancelledOutputPipes(t *testing.T) {
	cmd := commandExecutionFixture(t, "cancelled-pipes")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err := runCommand(ctx, config{}, cmd)
	if err == nil || !strings.Contains(err.Error(), "context deadline exceeded") {
		t.Fatalf("cancelled execution must fail explicitly: %v", err)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("cancelled inherited pipes exceeded their bound: %s", elapsed)
	}
}

func TestCommandOutputRetainsOnlyTheLimit(t *testing.T) {
	var output commandOutput
	for _, part := range []string{strings.Repeat("a", commandMaxOutput-1), "b", "c", "discarded"} {
		n, err := output.Write([]byte(part))
		if err != nil || n != len(part) {
			t.Fatalf("output must continue draining: written=%d error=%v", n, err)
		}
	}
	if !output.overflow || output.buffer.Len() != commandMaxOutput || output.buffer.Bytes()[commandMaxOutput-1] != 'b' {
		t.Fatal("output retention must stop at the exact byte limit")
	}
}

func TestCommandPollWaitsLongWhenRefused(t *testing.T) {
	previous := commandRefusedRetry
	commandRefusedRetry = 200 * time.Millisecond
	defer func() { commandRefusedRetry = previous }()
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		polls.Add(1)
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"success":false,"error":"Probe-only agents cannot use the command channel"}`))
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	pollCommands(ctx, config{adminURL: server.URL}, state{AgentID: "probe", Credential: "fixture"}, &actionSet{actions: []string{"noop"}})
	// About one poll per refusal interval, not the error backoff's quick retries.
	if got := polls.Load(); got < 2 || got > 4 {
		t.Fatalf("polls while refused = %d, want 2-4", got)
	}
}

// replicaFixture registers an action whose one step is `reload` and returns
// an exec prefix that runs it as the named target.
func replicaFixture(t *testing.T, replicated bool) (agentCommand, func(name string) string) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROBIN_TEST_COMMAND_HELPER", "1")
	const action = "test.reload"
	commandSpecs[action] = commandSpec{"rspamd", fixed("reload")}
	if replicated {
		replicatedActions[action] = true
	}
	t.Cleanup(func() {
		delete(commandSpecs, action)
		delete(replicatedActions, action)
	})
	prefix := func(name string) string { return executable + " -test.run=^TestCommandExecutionHelper$ -- " + name }
	return agentCommand{ServiceID: "rs1", ServiceType: "rspamd", Action: action}, prefix
}

func TestReloadReachesEveryRunningReplicaAndReportsEachThatFails(t *testing.T) {
	cmd, prefix := replicaFixture(t, true)
	fakeContainers(t, map[string]string{"idle": "stopped"})
	c := config{
		execPrefix: map[string]string{"rs1": prefix("first")},
		execReplicas: map[string][]string{"rs1": {
			prefix("second"), "docker exec gone", "docker exec idle", prefix("broken"), prefix("third"),
		}},
	}
	output, err := runCommand(context.Background(), c, cmd)
	if output != "first reloaded\nsecond reloaded\nthird reloaded" {
		t.Fatalf("output = %q; want every running target reloaded, past the one that failed", output)
	}
	if err == nil || !strings.HasPrefix(err.Error(), prefix("broken")+": reload: ") || !strings.Contains(err.Error(), "config error") {
		t.Fatalf("err = %v; want the failed replica named with its output", err)
	}
}

func TestReloadThatFailsOnTheServiceLeavesItsReplicasAlone(t *testing.T) {
	cmd, prefix := replicaFixture(t, true)
	c := config{
		execPrefix:   map[string]string{"rs1": prefix("broken")},
		execReplicas: map[string][]string{"rs1": {prefix("second")}},
	}
	output, err := runCommand(context.Background(), c, cmd)
	if err == nil || output != "" {
		t.Fatalf("runCommand = %q, %v; want the service's failure and no replica run", output, err)
	}
}

func TestActionsOtherThanReloadsRunOnlyOnTheFirstPrefix(t *testing.T) {
	cmd, prefix := replicaFixture(t, false)
	c := config{
		execPrefix:   map[string]string{"rs1": prefix("first")},
		execReplicas: map[string][]string{"rs1": {prefix("second")}},
	}
	if output, err := runCommand(context.Background(), c, cmd); err != nil || output != "first reloaded" {
		t.Fatalf("runCommand = %q, %v; want it run on the first prefix only", output, err)
	}
}

func TestReplicatedActionsAreTheReloads(t *testing.T) {
	for action := range replicatedActions {
		if !strings.HasSuffix(action, ".reload") || commandSpecs[action].build == nil {
			t.Errorf("%s is replicated but is not a known reload", action)
		}
	}
	for action := range commandSpecs {
		if strings.HasSuffix(action, ".reload") && !replicatedActions[action] {
			t.Errorf("%s does not reach replicas", action)
		}
	}
}
