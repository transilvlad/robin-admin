package main

import (
	"context"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// The agent reloads, restarts and firewalls the host it runs on. So that a test
// that forgets a stand-in never does that to the machine it runs on, the test
// binary starts only itself, programs a test wrote under the temporary
// directory, and those named with allowProgram. Anything else is a panic, which
// ends the test run.

var (
	allowedMu       sync.Mutex
	allowedPrograms = map[string]int{}
	realProcess     = newProcess
)

func TestMain(m *testing.M) {
	newProcess = guardedProcess
	os.Exit(m.Run())
}

// allowProgram lets this test start a real program. Never name one that acts on
// a service, a container or the firewall.
func allowProgram(t *testing.T, name string) {
	t.Helper()
	add := func(n int) {
		allowedMu.Lock()
		defer allowedMu.Unlock()
		allowedPrograms[name] += n
	}
	add(1)
	t.Cleanup(func() { add(-1) })
}

func guardedProcess(ctx context.Context, name string, args ...string) *exec.Cmd {
	allowedMu.Lock()
	allowed := allowedPrograms[name] > 0
	allowedMu.Unlock()
	// One that is not installed here is refused too: it may be on another host.
	found, err := exec.LookPath(name)
	if !allowed && (err != nil || !isStandIn(found)) {
		panic(fmt.Sprintf("this test would run the real %s: give it a stand-in", name))
	}
	return realProcess(ctx, name, args...)
}

func isStandIn(program string) bool {
	resolve := func(path string) string {
		if absolute, err := filepath.Abs(path); err == nil {
			path = absolute
		}
		if real, err := filepath.EvalSymlinks(path); err == nil {
			path = real
		}
		return path
	}
	program = resolve(program)
	if self, err := os.Executable(); err == nil && program == resolve(self) {
		return true
	}
	inside, err := filepath.Rel(resolve(os.TempDir()), program)
	return err == nil && inside != ".." && !strings.HasPrefix(inside, ".."+string(filepath.Separator))
}

func TestARealProgramIsNeverRunByATest(t *testing.T) {
	// A program every host has, standing for nft, docker or systemctl.
	program := "ls"
	if runtime.GOOS == "windows" {
		program = "cmd"
	}
	argv := []string{program}
	gate := &sshGate{available: true, nft: runNFT}
	dir := t.TempDir()
	for name, run := range map[string]func(){
		"apply step":        func() { _, _ = runApplyCommand(context.Background(), argv) },
		"container command": func() { _, _ = runContainerCommand(context.Background(), argv) },
		"owner query":       func() { _, _ = runOwnerQuery(context.Background(), argv) },
		"log reader":        func() { _ = streamLines(context.Background(), argv, false, func([]byte) bool { return true }) },
		"tool probe": func() {
			probeTool(context.Background(), config{execPrefix: map[string]string{"s": program}}, "s", "tool")
		},
		// nft from outside the temporary directory, as on a host with the gate.
		"ssh gate": func() {
			previous := newProcess
			defer func() { newProcess = previous }()
			newProcess = func(ctx context.Context, name string, args ...string) *exec.Cmd {
				if name != "nft" {
					t.Errorf("the gate ran %s", name)
				}
				return previous(ctx, program, args...)
			}
			gate.sync(context.Background(), nil, "", nil)
		},
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if message := fmt.Sprint(recover()); !strings.Contains(message, "this test would run the real "+program) {
					t.Fatalf("recovered %q; want the run refused", message)
				} else {
					t.Log(message)
				}
			}()
			run()
		})
	}

	// A stand-in runs.
	standIn := filepath.Join(dir, "tool")
	if !isStandIn(standIn) || isStandIn(filepath.Join(filepath.Dir(resolveTemp()), "elsewhere", "tool")) {
		t.Fatal("stand-ins are told by the temporary directory they are in")
	}
}

func resolveTemp() string {
	if real, err := filepath.EvalSymlinks(os.TempDir()); err == nil {
		return real
	}
	return os.TempDir()
}

// Everything goes through newProcess, or the guard above would not see it.
func TestOnlyNewProcessStartsPrograms(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("no source files: %v", err)
	}
	starters := map[string]bool{
		"exec.Command": true, "exec.CommandContext": true, "exec.Cmd": true,
		"os.StartProcess": true, "syscall.Exec": true, "syscall.ForkExec": true, "syscall.StartProcess": true,
	}
	for _, name := range files {
		set := token.NewFileSet()
		file, err := parser.ParseFile(set, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(node ast.Node) bool {
			selector, ok := node.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			pkg, ok := selector.X.(*ast.Ident)
			if !ok || !starters[pkg.Name+"."+selector.Sel.Name] {
				return true
			}
			call := pkg.Name + "." + selector.Sel.Name
			if (name == "process.go" && call == "exec.CommandContext") || (name == "process_guard_test.go" && call == "exec.Cmd") {
				return true
			}
			t.Errorf("%s: %s; use newProcess", set.Position(node.Pos()), call)
			return true
		})
	}
}
