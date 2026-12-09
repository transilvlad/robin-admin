package main

import (
	"context"
	"errors"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func gateEnv(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

func TestSSHGateConfig(t *testing.T) {
	if c := loadSSHGateConfig(gateEnv(nil)); c.enabled || c.problem != "" {
		t.Fatalf("gate should be off by default: %+v", c)
	}
	c := loadSSHGateConfig(gateEnv(map[string]string{
		"ROBIN_AGENT_SSH_GATE": "1", "ROBIN_AGENT_SSH_GATE_PORTS": "2222, 22,22",
		"ROBIN_AGENT_SSH_GATE_BREAK_GLASS": "192.0.2.10, 2001:db8::/48", "ROBIN_AGENT_SSH_GATE_FAIL_OPEN_AFTER": "10m",
	}))
	if c.problem != "" || !c.enabled || len(c.ports) != 2 || c.ports[0] != 22 || c.failOpenAfter != 10*time.Minute {
		t.Fatalf("unexpected config: %+v", c)
	}
	if c.breakGlass[0].String() != "192.0.2.10/32" || c.breakGlass[1].String() != "2001:db8::/48" {
		t.Fatalf("break-glass networks: %v", c.breakGlass)
	}
	for name, env := range map[string]map[string]string{
		"no break-glass": {"ROBIN_AGENT_SSH_GATE": "1"},
		"bad port":       {"ROBIN_AGENT_SSH_GATE": "1", "ROBIN_AGENT_SSH_GATE_BREAK_GLASS": "192.0.2.1", "ROBIN_AGENT_SSH_GATE_PORTS": "70000"},
		"bad network":    {"ROBIN_AGENT_SSH_GATE": "1", "ROBIN_AGENT_SSH_GATE_BREAK_GLASS": "192.0.2.1; drop"},
		"short window":   {"ROBIN_AGENT_SSH_GATE": "1", "ROBIN_AGENT_SSH_GATE_BREAK_GLASS": "192.0.2.1", "ROBIN_AGENT_SSH_GATE_FAIL_OPEN_AFTER": "10s"},
	} {
		if loadSSHGateConfig(gateEnv(env)).problem == "" {
			t.Errorf("%s: accepted", name)
		}
	}
	allowed := loadSSHGateConfig(gateEnv(map[string]string{"ROBIN_AGENT_SSH_GATE": "true", "ROBIN_AGENT_SSH_GATE_ALLOW_NO_BREAK_GLASS": "1"}))
	if allowed.problem != "" {
		t.Fatalf("explicitly allowed gate without break-glass: %s", allowed.problem)
	}
}

func TestParseGateNetwork(t *testing.T) {
	for input, want := range map[string]string{
		"203.0.113.7":         "203.0.113.7/32",
		"203.0.113.7/24":      "203.0.113.0/24",
		"2001:db8::1":         "2001:db8::1/128",
		"::ffff:198.51.100.9": "198.51.100.9/32",
		"::ffff:0:0/96":       "0.0.0.0/0",
	} {
		if got, ok := parseGateNetwork(input); !ok || got.String() != want {
			t.Errorf("%s: got %v %v, want %s", input, got, ok, want)
		}
	}
	for _, input := range []string{"", "fe80::1%eth0", "203.0.113.7/33", "::ffff:0:0/80", "example.com", "1.2.3.4 } accept"} {
		if _, ok := parseGateNetwork(input); ok {
			t.Errorf("%q accepted", input)
		}
	}
}

func entry(network string, timeout time.Duration) sshGateEntry {
	return sshGateEntry{prefix: netip.MustParsePrefix(network), timeout: timeout}
}

func TestLayerEntriesSeparatesOverlaps(t *testing.T) {
	layers, dropped := layerEntries([]sshGateEntry{
		entry("203.0.113.7/32", 2*time.Hour),
		entry("0.0.0.0/0", 30*time.Minute),
		entry("198.51.100.0/24", 10*time.Minute), // inside 0.0.0.0/0, which lasts longer
		entry("2001:db8::/64", time.Hour),
	}, true)
	if dropped != 0 || len(layers[0]) != 1 || len(layers[1]) != 1 || len(layers[2]) != 0 {
		t.Fatalf("layers %v dropped %d", layers, dropped)
	}
	if layers[0][0] != "0.0.0.0/0 timeout 1800s" || layers[1][0] != "203.0.113.7/32 timeout 7200s" {
		t.Fatalf("layers %v", layers)
	}
	nested := []sshGateEntry{
		entry("10.0.0.0/8", time.Minute), entry("10.1.0.0/16", 2*time.Minute), entry("10.1.1.0/24", 3*time.Minute),
		entry("10.1.1.0/28", 4*time.Minute), entry("10.1.1.1/32", 5*time.Minute),
	}
	if _, dropped := layerEntries(nested, true); dropped != 1 {
		t.Fatalf("five nested networks need one more layer than exists; dropped %d", dropped)
	}
}

func TestRenderSSHGate(t *testing.T) {
	c := sshGateConfig{enabled: true, ports: []int{22, 2222}, breakGlass: []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24")}}
	script, dropped := renderSSHGate(c, []sshGateEntry{entry("203.0.113.7/32", 90*time.Second), entry("2001:db8::/64", time.Hour)}, time.Hour)
	if dropped != 0 {
		t.Fatalf("dropped %d", dropped)
	}
	for _, want := range []string{
		"table inet robin_agent_ssh_gate\ndelete table inet robin_agent_ssh_gate\n",
		"elements = { 192.0.2.0/24 }",
		"elements = { 203.0.113.7/32 timeout 90s }",
		"elements = { 2001:db8::/64 timeout 3600s }",
		"elements = { tcp timeout 3600s }",
		"iif \"lo\" return",
		"tcp dport { 22, 2222 } ct state { new, untracked } meta l4proto @armed jump ssh",
		"    drop\n  }\n}\n",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("script lacks %q:\n%s", want, script)
		}
	}
	if strings.Contains(script, "elements = {  }") || strings.Count(script, "elements") != 4 {
		t.Errorf("empty sets must have no elements line:\n%s", script)
	}
}

func TestAccessListTimeoutsUseServerTime(t *testing.T) {
	list := sshAccessList{ServerTime: "2020-01-01T00:00:00Z"}
	list.Entries = append(list.Entries,
		struct {
			Network   string `json:"network"`
			ExpiresAt string `json:"expiresAt"`
		}{"203.0.113.7/32", "2020-01-01T00:15:00Z"},
		struct {
			Network   string `json:"network"`
			ExpiresAt string `json:"expiresAt"`
		}{"198.51.100.1/32", "2019-12-31T23:00:00Z"},
		struct {
			Network   string `json:"network"`
			ExpiresAt string `json:"expiresAt"`
		}{"198.51.100.2/32", "2021-01-01T00:00:00Z"},
	)
	entries, err := list.gateEntries(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].timeout != 15*time.Minute-5*time.Second || entries[1].timeout != sshGateMaxTimeout {
		t.Fatalf("entries %+v", entries)
	}
	list.Entries[0].Network = "203.0.113.7/32 } accept"
	if _, err := list.gateEntries(0); err == nil {
		t.Fatal("invalid network accepted")
	}
	if _, err := (sshAccessList{ServerTime: "yesterday"}).gateEntries(0); err == nil {
		t.Fatal("invalid serverTime accepted")
	}
}

type fakeGateKernel struct {
	scripts []string
	fail    error
}

func (k *fakeGateKernel) run(_ context.Context, script string) error {
	k.scripts = append(k.scripts, script)
	return k.fail
}

const etagA = `"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`
const etagB = `"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"`

type fakeAccess struct {
	calls     []string
	etag      string
	unchanged bool
	transient bool
	err       error
	list      sshAccessList
}

func (f *fakeAccess) fetch(_ context.Context, ifNoneMatch string) (sshAccessList, string, bool, bool, error) {
	f.calls = append(f.calls, ifNoneMatch)
	return f.list, f.etag, f.unchanged, f.transient, f.err
}

func newTestGate() (*sshGate, *fakeGateKernel, *time.Time) {
	kernel := &fakeGateKernel{}
	now := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	g := &sshGate{
		cfg:       sshGateConfig{enabled: true, ports: []int{22}, breakGlass: []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24")}, failOpenAfter: time.Hour},
		available: true, nft: kernel.run, mode: "open_outage",
	}
	g.now = func() time.Time { return now }
	return g, kernel, &now
}

func TestSSHGateSync(t *testing.T) {
	ctx := context.Background()
	g, kernel, now := newTestGate()
	access := &fakeAccess{etag: etagA, list: sshAccessList{ServerTime: "2020-01-01T00:00:00Z"}}

	g.sync(ctx, access.fetch, etagA, nil)
	if g.mode != "enforcing" || g.appliedEtag != etagA || len(access.calls) != 1 || access.calls[0] != "" {
		t.Fatalf("first sync: mode %s etag %s calls %v", g.mode, g.appliedEtag, access.calls)
	}
	if !strings.Contains(kernel.scripts[0], "delete table inet robin_agent_ssh_gate") {
		t.Fatalf("first sync must replace the table: %s", kernel.scripts[0])
	}

	// Unchanged list: renew the armed timeout without fetching.
	g.sync(ctx, access.fetch, etagA, nil)
	if len(access.calls) != 1 || !strings.HasPrefix(kernel.scripts[1], "flush set inet robin_agent_ssh_gate armed") {
		t.Fatalf("unchanged list should only re-arm: calls %v scripts %v", access.calls, kernel.scripts)
	}

	// New version, but the list turns out unchanged.
	access.unchanged = true
	g.sync(ctx, access.fetch, etagB, nil)
	if access.calls[1] != etagA || g.mode != "enforcing" {
		t.Fatalf("expected a conditional fetch: %v", access.calls)
	}
	access.unchanged = false

	// Outage: stay enforcing until the kernel timeout would have expired.
	*now = now.Add(30 * time.Minute)
	g.sync(ctx, access.fetch, "", errors.New("unreachable"))
	if g.mode != "enforcing" {
		t.Fatalf("mode %s during a short outage", g.mode)
	}
	*now = now.Add(31 * time.Minute)
	g.sync(ctx, access.fetch, "", errors.New("unreachable"))
	if g.mode != "open_outage" || g.appliedEtag != "" {
		t.Fatalf("mode %s after the outage window", g.mode)
	}

	// Recovery rebuilds the table from a full list.
	scripts := len(kernel.scripts)
	g.sync(ctx, access.fetch, etagA, nil)
	if g.mode != "enforcing" || access.calls[len(access.calls)-1] != "" || len(kernel.scripts) != scripts+1 {
		t.Fatalf("recovery: mode %s calls %v", g.mode, access.calls)
	}

	// A list that can't be used opens the gate at once.
	access.list.ServerTime = "bad"
	g.sync(ctx, access.fetch, etagB, nil)
	if g.mode != "open_error" || g.problem == "" || kernel.scripts[len(kernel.scripts)-1] != disarmScript() {
		t.Fatalf("invalid list: mode %s problem %q", g.mode, g.problem)
	}
}

func TestSSHGateFailures(t *testing.T) {
	ctx := context.Background()
	list := sshAccessList{ServerTime: "2020-01-01T00:00:00Z"}

	g, kernel, _ := newTestGate()
	g.sync(ctx, (&fakeAccess{etag: etagA, list: list}).fetch, "", nil)
	if g.mode != "open_error" || kernel.scripts[0] != disarmScript() {
		t.Fatalf("missing heartbeat ETag: mode %s", g.mode)
	}

	g, _, _ = newTestGate()
	g.sync(ctx, (&fakeAccess{err: errors.New("HTTP 503"), transient: true}).fetch, etagA, nil)
	if g.mode != "open_outage" {
		t.Fatalf("transient error before any sync: mode %s", g.mode)
	}

	g, _, _ = newTestGate()
	g.sync(ctx, (&fakeAccess{err: errors.New("HTTP 403")}).fetch, etagA, nil)
	if g.mode != "open_error" {
		t.Fatalf("permanent error: mode %s", g.mode)
	}

	g, _, _ = newTestGate()
	g.sync(ctx, (&fakeAccess{etag: "weak", list: list}).fetch, etagA, nil)
	if g.mode != "open_error" {
		t.Fatalf("invalid list ETag: mode %s", g.mode)
	}

	g, kernel, _ = newTestGate()
	kernel.fail = errors.New("nft: syntax error")
	g.sync(ctx, (&fakeAccess{etag: etagA, list: list}).fetch, etagA, nil)
	if g.mode != "open_error" || g.problem != "nft: syntax error" {
		t.Fatalf("nft failure: mode %s problem %q", g.mode, g.problem)
	}

	// A failed re-arm (table removed by hand) rebuilds from a full list.
	g, kernel, _ = newTestGate()
	access := &fakeAccess{etag: etagA, list: list}
	g.sync(ctx, access.fetch, etagA, nil)
	kernel.fail = errors.New("nft: No such file or directory")
	g.sync(ctx, access.fetch, etagA, nil)
	if access.calls[len(access.calls)-1] != "" {
		t.Fatalf("expected an unconditional fetch after a failed re-arm: %v", access.calls)
	}
}

func TestSSHGateDisabledRemovesTableOnce(t *testing.T) {
	g, kernel, _ := newTestGate()
	g.cfg.enabled = false
	g.start(context.Background())
	g.sync(context.Background(), nil, "", nil)
	g.sync(context.Background(), nil, "", nil)
	if g.mode != "disabled" || len(kernel.scripts) != 1 || kernel.scripts[0] != disarmScript() {
		t.Fatalf("mode %s scripts %v", g.mode, kernel.scripts)
	}
	report := g.report()
	if report["enabled"] != false || report["mode"] != "disabled" {
		t.Fatalf("report %v", report)
	}
}

func TestSSHGateReport(t *testing.T) {
	g, _, _ := newTestGate()
	g.mode, g.appliedEtag, g.entries = "enforcing", etagA, 3
	report := g.report()
	if report["appliedEtag"] != etagA || report["entries"] != 3 || report["enabled"] != true {
		t.Fatalf("report %v", report)
	}
	if bg := report["breakGlass"].([]string); len(bg) != 1 || bg[0] != "192.0.2.0/24" {
		t.Fatalf("break-glass %v", bg)
	}
	g.mode = "open_outage"
	if _, ok := g.report()["appliedEtag"]; ok {
		t.Fatal("an open gate must not claim an applied list")
	}
	var nilGate *sshGate
	if nilGate.report() != nil {
		t.Fatal("nil gate must report nothing")
	}
}
