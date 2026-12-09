package main

// SSH gate: limits new SSH connections on this host to the networks Robin
// Admin grants plus local break-glass networks. It owns one nftables table
// and never touches other rules, so it can only narrow access.
//
// Fail-open lives in the kernel: the `armed` set element carries a timeout
// that each successful sync renews. If the agent dies or Robin Admin stays
// unreachable, the element expires and the gate stops filtering on its own.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	sshGateTable = "robin_agent_ssh_gate"
	// Overlapping networks can't share an nftables interval set, so they are
	// spread over a few sets that the chain checks in turn.
	sshGateLayers     = 4
	sshGateMaxEntries = 16384
	sshGateMaxTimeout = 8 * 24 * time.Hour
)

var sshGateEtag = regexp.MustCompile(`^"[a-f0-9]{64}"$`)

type sshGateConfig struct {
	enabled       bool
	ports         []int
	breakGlass    []netip.Prefix
	failOpenAfter time.Duration
	// problem stops enforcement: the gate stays open and reports it.
	problem string
}

func loadSSHGateConfig(getenv func(string) string) sshGateConfig {
	value := strings.ToLower(strings.TrimSpace(getenv("ROBIN_AGENT_SSH_GATE")))
	c := sshGateConfig{enabled: value == "1" || value == "true", ports: []int{22}, failOpenAfter: time.Hour}
	if !c.enabled {
		return c
	}
	if raw := strings.TrimSpace(getenv("ROBIN_AGENT_SSH_GATE_PORTS")); raw != "" {
		c.ports = nil
		for _, field := range strings.Split(raw, ",") {
			port, err := strconv.Atoi(strings.TrimSpace(field))
			if err != nil || port < 1 || port > 65535 {
				c.problem = "ROBIN_AGENT_SSH_GATE_PORTS must list TCP ports"
				return c
			}
			c.ports = append(c.ports, port)
		}
		sort.Ints(c.ports)
		c.ports = compactInts(c.ports)
	}
	for _, field := range strings.Split(getenv("ROBIN_AGENT_SSH_GATE_BREAK_GLASS"), ",") {
		if field = strings.TrimSpace(field); field == "" {
			continue
		}
		prefix, ok := parseGateNetwork(field)
		if !ok {
			c.problem = "ROBIN_AGENT_SSH_GATE_BREAK_GLASS has an invalid network"
			return c
		}
		c.breakGlass = append(c.breakGlass, prefix)
	}
	allowNone := strings.TrimSpace(getenv("ROBIN_AGENT_SSH_GATE_ALLOW_NO_BREAK_GLASS"))
	if len(c.breakGlass) == 0 && allowNone != "1" && allowNone != "true" {
		c.problem = "No break-glass network is configured"
		return c
	}
	if raw := strings.TrimSpace(getenv("ROBIN_AGENT_SSH_GATE_FAIL_OPEN_AFTER")); raw != "" {
		duration, err := time.ParseDuration(raw)
		if err != nil || duration < time.Minute || duration > 24*time.Hour {
			c.problem = "ROBIN_AGENT_SSH_GATE_FAIL_OPEN_AFTER must be between 1m and 24h"
			return c
		}
		c.failOpenAfter = duration
	}
	return c
}

func compactInts(values []int) []int {
	out := values[:0]
	for i, value := range values {
		if i == 0 || value != values[i-1] {
			out = append(out, value)
		}
	}
	return out
}

// parseGateNetwork accepts an address or CIDR. IPv4-mapped IPv6 becomes
// IPv4, since IPv4 clients reach the host as IPv4 packets.
func parseGateNetwork(value string) (netip.Prefix, bool) {
	var prefix netip.Prefix
	if strings.Contains(value, "/") {
		parsed, err := netip.ParsePrefix(value)
		if err != nil {
			return netip.Prefix{}, false
		}
		prefix = parsed
	} else {
		addr, err := netip.ParseAddr(value)
		if err != nil || addr.Zone() != "" {
			return netip.Prefix{}, false
		}
		prefix = netip.PrefixFrom(addr, addr.BitLen())
	}
	if prefix.Addr().Zone() != "" {
		return netip.Prefix{}, false
	}
	if prefix.Addr().Is4In6() {
		if prefix.Bits() < 96 {
			return netip.Prefix{}, false
		}
		prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
	}
	return prefix.Masked(), true
}

type sshGateEntry struct {
	prefix  netip.Prefix
	timeout time.Duration
}

// renderSSHGate builds one nft transaction that replaces the gate's table.
// It returns how many entries had no free layer and were left out.
func renderSSHGate(c sshGateConfig, entries []sshGateEntry, armFor time.Duration) (string, int) {
	layers4, dropped4 := layerEntries(entries, true)
	layers6, dropped6 := layerEntries(entries, false)
	var b strings.Builder
	fmt.Fprintf(&b, "table inet %s\ndelete table inet %s\ntable inet %s {\n", sshGateTable, sshGateTable, sshGateTable)
	var break4, break6 []string
	for _, prefix := range c.breakGlass {
		if prefix.Addr().Is4() {
			break4 = append(break4, prefix.String())
		} else {
			break6 = append(break6, prefix.String())
		}
	}
	writeSet(&b, "break4", "ipv4_addr", "interval", break4)
	writeSet(&b, "break6", "ipv6_addr", "interval", break6)
	for i := 0; i < sshGateLayers; i++ {
		writeSet(&b, fmt.Sprintf("allow4_%d", i), "ipv4_addr", "interval, timeout", layers4[i])
		writeSet(&b, fmt.Sprintf("allow6_%d", i), "ipv6_addr", "interval, timeout", layers6[i])
	}
	writeSet(&b, "armed", "inet_proto", "timeout", []string{"tcp timeout " + nftSeconds(armFor)})
	ports := make([]string, len(c.ports))
	for i, port := range c.ports {
		ports[i] = strconv.Itoa(port)
	}
	fmt.Fprintf(&b, "  chain input {\n    type filter hook input priority -5; policy accept;\n")
	fmt.Fprintf(&b, "    iif \"lo\" return\n")
	// Untracked packets (a notrack rule) are checked too, or they would skip the gate.
	fmt.Fprintf(&b, "    tcp dport { %s } ct state { new, untracked } meta l4proto @armed jump ssh\n  }\n", strings.Join(ports, ", "))
	b.WriteString("  chain ssh {\n    ip saddr @break4 accept\n    ip6 saddr @break6 accept\n")
	for i := 0; i < sshGateLayers; i++ {
		fmt.Fprintf(&b, "    ip saddr @allow4_%d accept\n    ip6 saddr @allow6_%d accept\n", i, i)
	}
	b.WriteString("    drop\n  }\n}\n")
	return b.String(), dropped4 + dropped6
}

func writeSet(b *strings.Builder, name, kind, flags string, elements []string) {
	fmt.Fprintf(b, "  set %s {\n    type %s; flags %s;\n", name, kind, flags)
	if len(elements) > 0 {
		fmt.Fprintf(b, "    elements = { %s }\n", strings.Join(elements, ", "))
	}
	b.WriteString("  }\n")
}

func nftSeconds(d time.Duration) string {
	seconds := int64((d + time.Second - 1) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	return strconv.FormatInt(seconds, 10) + "s"
}

// layerEntries places each network of one family in the first set where it
// overlaps nothing. A network inside a broader one that lasts at least as
// long is redundant and skipped.
func layerEntries(entries []sshGateEntry, ipv4 bool) ([sshGateLayers][]string, int) {
	var family []sshGateEntry
	for _, entry := range entries {
		if entry.prefix.Addr().Is4() == ipv4 && entry.timeout > 0 {
			family = append(family, entry)
		}
	}
	sort.SliceStable(family, func(i, j int) bool {
		if family[i].prefix.Bits() != family[j].prefix.Bits() {
			return family[i].prefix.Bits() < family[j].prefix.Bits()
		}
		return family[i].prefix.Addr().Less(family[j].prefix.Addr())
	})
	var placed [sshGateLayers][]sshGateEntry
	var out [sshGateLayers][]string
	dropped := 0
next:
	for _, entry := range family {
		for _, layer := range placed {
			for _, other := range layer {
				if other.prefix.Bits() <= entry.prefix.Bits() && other.prefix.Contains(entry.prefix.Addr()) && other.timeout >= entry.timeout {
					continue next
				}
			}
		}
		for i := range placed {
			free := true
			for _, other := range placed[i] {
				if other.prefix.Overlaps(entry.prefix) {
					free = false
					break
				}
			}
			if free {
				placed[i] = append(placed[i], entry)
				out[i] = append(out[i], entry.prefix.String()+" timeout "+nftSeconds(entry.timeout))
				continue next
			}
		}
		dropped++
	}
	return out, dropped
}

// sshAccessList is the manifest from GET /api/fleet/agent/ssh-access.
type sshAccessList struct {
	ServerTime string `json:"serverTime"`
	Entries    []struct {
		Network   string `json:"network"`
		ExpiresAt string `json:"expiresAt"`
	} `json:"entries"`
}

// gateEntries converts absolute expiries to timeouts using the server's
// clock, so the host clock doesn't matter. elapsed is the time since the
// list was received.
func (l sshAccessList) gateEntries(elapsed time.Duration) ([]sshGateEntry, error) {
	if len(l.Entries) > sshGateMaxEntries {
		return nil, errors.New("SSH access list is too long")
	}
	serverTime, err := time.Parse(time.RFC3339Nano, l.ServerTime)
	if err != nil {
		return nil, errors.New("SSH access list has no valid serverTime")
	}
	entries := make([]sshGateEntry, 0, len(l.Entries))
	for _, raw := range l.Entries {
		prefix, ok := parseGateNetwork(raw.Network)
		if !ok {
			return nil, errors.New("SSH access list has an invalid network")
		}
		expires, err := time.Parse(time.RFC3339Nano, raw.ExpiresAt)
		if err != nil {
			return nil, errors.New("SSH access list has an invalid expiry")
		}
		timeout := min(expires.Sub(serverTime)-elapsed, sshGateMaxTimeout)
		if timeout > 0 {
			entries = append(entries, sshGateEntry{prefix: prefix, timeout: timeout})
		}
	}
	return entries, nil
}

type nftRunner func(ctx context.Context, script string) error

func runNFT(ctx context.Context, script string) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "nft", "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	output, err := cmd.CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(strings.SplitN(string(output), "\n", 2)[0])
		if message == "" {
			message = err.Error()
		}
		return fmt.Errorf("nft: %s", message)
	}
	return nil
}

// sshAccessFetch returns the list, the ETag, whether it was unchanged (304),
// and whether a failure is transient (network or server error).
type sshAccessFetch func(ctx context.Context, ifNoneMatch string) (list sshAccessList, etag string, unchanged bool, transient bool, err error)

func fetchSSHAccess(client *http.Client, c config, s state) sshAccessFetch {
	return func(ctx context.Context, ifNoneMatch string) (sshAccessList, string, bool, bool, error) {
		ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.adminURL+"/api/fleet/agent/ssh-access", nil)
		if err != nil {
			return sshAccessList{}, "", false, false, err
		}
		req.Header.Set("Authorization", "Bearer "+s.Credential)
		req.Header.Set("X-Robin-Agent-Id", s.AgentID)
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		resp, err := client.Do(req)
		if err != nil {
			return sshAccessList{}, "", false, true, err
		}
		defer resp.Body.Close()
		etag := resp.Header.Get("ETag")
		switch {
		case resp.StatusCode == http.StatusNotModified:
			return sshAccessList{}, etag, true, false, nil
		case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 && resp.StatusCode != http.StatusRequestEntityTooLarge:
			return sshAccessList{}, "", false, true, fmt.Errorf("SSH access list: HTTP %d", resp.StatusCode)
		case resp.StatusCode != http.StatusOK:
			return sshAccessList{}, "", false, false, fmt.Errorf("SSH access list: HTTP %d", resp.StatusCode)
		}
		var env struct {
			Success bool          `json:"success"`
			Data    sshAccessList `json:"data"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&env); err != nil || !env.Success {
			return sshAccessList{}, "", false, false, errors.New("SSH access list was invalid")
		}
		return env.Data, etag, false, false, nil
	}
}

// sshGate tracks the gate's state. It is driven from the heartbeat loop only.
type sshGate struct {
	cfg       sshGateConfig
	available bool
	nft       nftRunner
	now       func() time.Time

	mode        string
	problem     string
	entries     int
	appliedEtag string
	lastSync    time.Time
	cleared     bool
}

func newSSHGate(cfg sshGateConfig) *sshGate {
	_, err := exec.LookPath("nft")
	return &sshGate{cfg: cfg, available: runtime.GOOS == "linux" && err == nil, nft: runNFT, now: time.Now}
}

// start reports what the kernel enforces before the first sync, so an agent
// restart neither opens the gate nor claims it is open.
func (g *sshGate) start(ctx context.Context) {
	switch {
	case !g.available:
		g.mode = "unavailable"
	case !g.cfg.enabled:
		g.mode = "disabled"
	case g.cfg.problem != "":
		g.openError(ctx, g.cfg.problem)
	default:
		g.mode = "open_outage"
		listCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if output, err := exec.CommandContext(listCtx, "nft", "list", "set", "inet", sshGateTable, "armed").Output(); err == nil &&
			strings.Contains(string(output), "tcp") {
			g.mode = "enforcing"
		}
	}
}

// report is the heartbeat's sshGate field.
func (g *sshGate) report() map[string]any {
	if g == nil {
		return nil
	}
	breakGlass := make([]string, len(g.cfg.breakGlass))
	for i, prefix := range g.cfg.breakGlass {
		breakGlass[i] = prefix.String()
	}
	report := map[string]any{
		"enabled": g.cfg.enabled && g.available, "mode": g.mode, "ports": g.cfg.ports,
		"breakGlass": breakGlass, "entries": g.entries,
	}
	if g.appliedEtag != "" && g.mode == "enforcing" {
		report["appliedEtag"] = g.appliedEtag
	}
	if g.problem != "" {
		report["error"] = g.problem
	}
	return report
}

// sync runs after every heartbeat. etag is the heartbeat's sshAccessEtag
// ("" when absent); heartbeatErr is set when the heartbeat failed.
func (g *sshGate) sync(ctx context.Context, fetch sshAccessFetch, etag string, heartbeatErr error) {
	if !g.available || !g.cfg.enabled {
		if g.available && !g.cleared {
			// Turning the gate off removes its table.
			if err := g.nft(ctx, disarmScript()); err != nil {
				log.Printf("robin-agent: ssh gate: %v", err)
			} else {
				g.cleared = true
			}
		}
		return
	}
	if g.cfg.problem != "" {
		return
	}
	if heartbeatErr != nil {
		g.outage()
		return
	}
	if etag == "" {
		g.openError(ctx, "Robin Admin did not send an SSH access list")
		return
	}
	ifNoneMatch := ""
	if g.mode == "enforcing" && etag == g.appliedEtag {
		if err := g.nft(ctx, rearmScript(g.cfg.failOpenAfter)); err == nil {
			g.lastSync = g.now()
			return
		}
		// The table changed under us: rebuild it from a fresh list.
	} else if g.mode == "enforcing" {
		ifNoneMatch = g.appliedEtag
	}
	received := g.now()
	list, listEtag, unchanged, transient, err := fetch(ctx, ifNoneMatch)
	switch {
	case err != nil && transient:
		log.Printf("robin-agent: ssh gate: %v", err)
		g.outage()
		return
	case err != nil:
		g.openError(ctx, err.Error())
		return
	case unchanged:
		if err := g.nft(ctx, rearmScript(g.cfg.failOpenAfter)); err != nil {
			g.openError(ctx, err.Error())
			return
		}
		g.lastSync = g.now()
		return
	case !sshGateEtag.MatchString(listEtag):
		g.openError(ctx, "SSH access list had no valid ETag")
		return
	}
	entries, err := list.gateEntries(g.now().Sub(received))
	if err != nil {
		g.openError(ctx, err.Error())
		return
	}
	script, dropped := renderSSHGate(g.cfg, entries, g.cfg.failOpenAfter)
	if err := g.nft(ctx, script); err != nil {
		g.openError(ctx, err.Error())
		return
	}
	if g.mode != "enforcing" {
		log.Printf("robin-agent: ssh gate enforcing (%d networks)", len(entries)-dropped)
	}
	g.mode, g.appliedEtag, g.entries, g.lastSync = "enforcing", listEtag, len(entries)-dropped, g.now()
	g.problem = ""
	if dropped > 0 {
		g.problem = fmt.Sprintf("%d overlapping networks were left out", dropped)
	}
}

// outage leaves the kernel to open the gate once the armed timeout runs out.
func (g *sshGate) outage() {
	if g.mode == "enforcing" && !g.lastSync.IsZero() && g.now().Sub(g.lastSync) < g.cfg.failOpenAfter {
		return
	}
	if g.mode != "open_outage" {
		log.Printf("robin-agent: ssh gate open: Robin Admin unreachable")
	}
	g.mode, g.appliedEtag = "open_outage", ""
}

func (g *sshGate) openError(ctx context.Context, problem string) {
	if g.mode != "open_error" || g.problem != problem {
		log.Printf("robin-agent: ssh gate open: %s", problem)
	}
	g.mode, g.problem, g.appliedEtag, g.entries = "open_error", problem, "", 0
	if g.available {
		if err := g.nft(ctx, disarmScript()); err != nil {
			log.Printf("robin-agent: ssh gate: %v", err)
		}
	}
}

func disarmScript() string {
	return fmt.Sprintf("table inet %s\ndelete table inet %s\n", sshGateTable, sshGateTable)
}

func rearmScript(armFor time.Duration) string {
	return fmt.Sprintf("flush set inet %s armed\nadd element inet %s armed { tcp timeout %s }\n", sshGateTable, sshGateTable, nftSeconds(armFor))
}
