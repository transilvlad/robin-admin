// robin-agent is the unified fleet agent for robin-admin.
//
// It runs on a mail-server host or container (or a combination of co-located
// applications) and dials OUT to robin-admin — so it works behind NAT and
// firewalls and inside containers, with only outbound egress. robin-admin never
// initiates a connection to the host.
//
// It enrolls once with a one-time token (or a pre-provisioned credential), then
// heartbeats, applies rendered config, ships metrics and new log lines, and runs
// allowlisted operational commands (commands.go) — all over the same outbound
// channel. The agent stays a thin executor: it runs commands and ships raw
// output, writes files robin-admin renders, and tails logs; robin-admin keeps
// all rendering/parsing.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// agentVersion is overridden at build time via -ldflags "-X main.agentVersion=<v>".
var agentVersion = "0.1.0-dev"

type config struct {
	adminURL        string
	agentID         string
	enrollmentToken string
	credential      string
	statePath       string
	insecureTLS     bool
	probes          []probe
	managedRoot     string
	applyOnly       bool
	// applyServices are applied in full even when applyOnly stages the rest.
	applyServices   map[string]bool
	redisAddr       string
	clamavAddr      string
	rspamdURL       string
	rspamdPassword  string
	robinMetricsURL string
	postgresDSN     string
	mariadbDSN      string
	mariadbClient   string
	execPrefix      map[string]string
	// execReplicas holds the further exec prefixes of a service listed more
	// than once in ROBIN_AGENT_EXEC_PREFIX, in order.
	execReplicas map[string][]string
}

type probe struct {
	serviceType string
	addr        string
}

type discoveredService struct {
	ServiceType string `json:"serviceType"`
	Detail      string `json:"detail,omitempty"`
	Source      string `json:"source,omitempty"`
}

type state struct {
	AgentID     string            `json:"agentId"`
	Credential  string            `json:"credential"`
	LastApplied map[string]string `json:"lastApplied,omitempty"`
	// AppliedFiles lists each service's managed files, so files dropped from
	// its manifest can be deleted.
	AppliedFiles map[string][]string `json:"appliedFiles,omitempty"`
	// AppliedContainers holds the ID of each container a service's config was
	// copied into. A container recreated since is back on its image's config,
	// so it is given the config again.
	AppliedContainers map[string]map[string]string `json:"appliedContainers,omitempty"`
	// FilesIn holds the ID of each container the applied files were copied
	// into, also one that missed main.cf changes. In any other container, a
	// file with the name of one of them came with its image.
	FilesIn map[string]map[string]string `json:"filesIn,omitempty"`
	// MissedPostconf holds, per service, main.cf values that containers have to
	// be given once they run again.
	MissedPostconf map[string][]unrestoredPostconf `json:"missedPostconf,omitempty"`
	// RestartBackoff holds, per service, the config whose restart failed and
	// when to try it again, so a container is not restarted every cycle.
	RestartBackoff map[string]restartBackoff `json:"restartBackoff,omitempty"`
	// SuccessReports keeps, per service, the report of its last successful
	// apply, to send again when Robin Admin does not have it as the latest.
	SuccessReports map[string]successReport `json:"successReports,omitempty"`
	// Unrestored holds, per service, what a failed apply could not put back.
	Unrestored map[string]*unrestored `json:"unrestored,omitempty"`
}

type successReport struct {
	Body map[string]any `json:"body"`
	Due  bool           `json:"due,omitempty"`
}

type restartBackoff struct {
	Sha   string        `json:"sha"`
	Wait  time.Duration `json:"wait"`
	Until time.Time     `json:"until"`
}

func statePathFromEnv() string {
	if path := os.Getenv("ROBIN_AGENT_STATE"); path != "" {
		return path
	}
	return "/var/lib/robin-agent/state.json"
}

func loadConfig() (config, error) {
	c := config{
		adminURL:        strings.TrimRight(os.Getenv("ROBIN_ADMIN_URL"), "/"),
		agentID:         os.Getenv("ROBIN_AGENT_ID"),
		enrollmentToken: os.Getenv("ROBIN_ENROLLMENT_TOKEN"),
		credential:      os.Getenv("ROBIN_AGENT_CREDENTIAL"),
		statePath:       statePathFromEnv(),
		insecureTLS:     os.Getenv("ROBIN_AGENT_INSECURE") == "1" || os.Getenv("ROBIN_AGENT_INSECURE") == "true",
	}
	if c.adminURL == "" {
		return c, fmt.Errorf("ROBIN_ADMIN_URL is required (e.g. http://robin-admin-server:3001)")
	}
	// ROBIN_AGENT_PROBE: comma-separated type=host:port entries, e.g.
	// "postfix=postfix:25,dovecot=dovecot:143,rspamd=spam-backend:11334".
	for _, entry := range strings.Split(os.Getenv("ROBIN_AGENT_PROBE"), ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		kind, addr, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		c.probes = append(c.probes, probe{serviceType: strings.TrimSpace(kind), addr: strings.TrimSpace(addr)})
	}
	c.managedRoot = os.Getenv("ROBIN_AGENT_MANAGED_ROOT")
	if c.managedRoot == "" {
		c.managedRoot = "/"
	}
	// Deliver rendered config to disk but skip the validate+reload step — for
	// hosts where a separate mechanism reloads the service, or for dev where
	// the service tooling isn't present.
	c.applyOnly = os.Getenv("ROBIN_AGENT_APPLY_ONLY") == "1" || os.Getenv("ROBIN_AGENT_APPLY_ONLY") == "true"
	// ROBIN_AGENT_APPLY_SERVICES: comma-separated service IDs applied in full
	// (copied in, validated, reloaded or restarted) even with apply-only on.
	for _, id := range strings.Split(os.Getenv("ROBIN_AGENT_APPLY_SERVICES"), ",") {
		if id = strings.TrimSpace(id); id != "" {
			if c.applyServices == nil {
				c.applyServices = map[string]bool{}
			}
			c.applyServices[id] = true
		}
	}
	c.redisAddr = os.Getenv("ROBIN_AGENT_REDIS_ADDR")
	if c.redisAddr == "" {
		c.redisAddr = "127.0.0.1:6379"
	}
	c.clamavAddr = os.Getenv("ROBIN_AGENT_CLAMAV_ADDR")
	if c.clamavAddr == "" {
		c.clamavAddr = "127.0.0.1:3310"
	}
	c.rspamdURL = strings.TrimRight(os.Getenv("ROBIN_AGENT_RSPAMD_URL"), "/")
	if c.rspamdURL == "" {
		c.rspamdURL = "http://127.0.0.1:11334"
	}
	c.rspamdPassword = os.Getenv("ROBIN_AGENT_RSPAMD_PASSWORD")
	c.robinMetricsURL = strings.TrimRight(os.Getenv("ROBIN_AGENT_ROBIN_METRICS_URL"), "/")
	if c.robinMetricsURL == "" {
		c.robinMetricsURL = "http://127.0.0.1:8080"
	}
	c.postgresDSN = os.Getenv("ROBIN_AGENT_POSTGRES_DSN")
	c.mariadbDSN = strings.TrimSpace(os.Getenv("ROBIN_AGENT_MARIADB_DSN"))
	c.mariadbClient = strings.TrimSpace(os.Getenv("ROBIN_AGENT_MARIADB_CLIENT"))
	// ROBIN_AGENT_EXEC_PREFIX: comma-separated serviceId=prefix entries whose
	// prefix is prepended to a service's exec-based collect/validate/reload
	// commands, so the agent can reach a service that is NOT a local host binary.
	// The service's own tool stays the command; the prefix says how to run it:
	//   host package  → (no entry): `doveadm stats dump`
	//   container     → suite-dovecot=docker exec suite-dovecot
	//   remote host   → mail1=ssh mail1
	// yielding e.g. `docker exec suite-dovecot doveadm stats dump`. This keeps
	// every service integration deployment-agnostic — robin-admin can manage an
	// arbitrary install of the service, not just a co-located one.
	// A service listed again names a replica (rspamd=docker exec suite-rspamd,
	// rspamd=docker exec suite-rspamd-2): config applies reach every replica and
	// reloads every running one; everything else runs where the first entry says.
	c.execPrefix = map[string]string{}
	c.execReplicas = map[string][]string{}
	for _, entry := range strings.Split(os.Getenv("ROBIN_AGENT_EXEC_PREFIX"), ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		id, prefix, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		id, prefix = strings.TrimSpace(id), strings.TrimSpace(prefix)
		if id == "" || prefix == "" {
			continue
		}
		if first, ok := c.execPrefix[id]; !ok {
			c.execPrefix[id] = prefix
		} else if prefix != first && !slices.Contains(c.execReplicas[id], prefix) {
			c.execReplicas[id] = append(c.execReplicas[id], prefix)
		}
	}
	return c, nil
}

// execArgv prepends any configured exec-prefix for this service so the agent can
// run the service's own tool wherever the service lives — locally (no prefix, a
// host package), inside a container (`docker exec <name>`), or on another host
// (`ssh <host>`). With no prefix it returns argv unchanged, so behaviour is
// byte-identical for co-located installs.
func (c config) execArgv(serviceID string, argv []string) []string {
	return prefixArgv(c.execPrefix[serviceID], argv)
}

// prefixArgv prepends one exec prefix, as execArgv does for a service's first.
func prefixArgv(prefix string, argv []string) []string {
	if prefix == "" {
		return argv
	}
	full := strings.Fields(prefix)
	if isSSHPrefix(prefix) {
		// ssh hands the words to the remote login shell as one string, so each
		// argument is quoted to reach the command intact.
		for _, arg := range argv {
			full = append(full, shellQuote(arg))
		}
		return full
	}
	return append(full, argv...)
}

// containerInfo is the state of the container an exec prefix runs in.
type containerInfo struct {
	id      string // changes when the container is recreated
	exists  bool
	running bool
}

// containerState reports whether the container an exec prefix runs in exists
// and is running. A prefix reached any other way, such as over ssh, is taken
// to be running, with no ID.
func containerState(ctx context.Context, prefix string) (containerInfo, error) {
	cli, container := containerExecTarget(prefix)
	if container == "" {
		return containerInfo{exists: true, running: true}, nil
	}
	out, err := runContainerCommand(ctx, []string{cli, "inspect", "--type", "container", "--format", "{{.Id}} {{.State.Running}}", container})
	if err != nil {
		// A replica that is not deployed, such as one whose Compose profile is
		// off, is skipped rather than failing everything else.
		if strings.Contains(strings.ToLower(string(out)), "no such") {
			return containerInfo{}, nil
		}
		return containerInfo{}, fmt.Errorf("%s inspect %s: %w: %s", cli, container, err, strings.TrimSpace(truncate(out, 200)))
	}
	id, running, _ := strings.Cut(strings.TrimSpace(string(out)), " ")
	return containerInfo{id: id, exists: true, running: running == "true"}, nil
}

// prefixName names an exec prefix in messages: its container, or the prefix.
func prefixName(prefix string) string {
	if _, container := containerExecTarget(prefix); container != "" {
		return container
	}
	return prefix
}

// isSSHPrefix reports whether an exec prefix runs commands on another host
// over ssh, where the agent can run commands but cannot place files.
func isSSHPrefix(prefix string) bool {
	fields := strings.Fields(prefix)
	return len(fields) > 0 && filepath.Base(fields[0]) == "ssh"
}

func shellQuote(arg string) string {
	if arg != "" && strings.IndexFunc(arg, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("-_./=:,@%+", r))
	}) < 0 {
		return arg
	}
	return "'" + strings.ReplaceAll(arg, "'", `'\''`) + "'"
}

// managedRelPath is a manifest file name as a path under the recipe's
// directory: subdirectories (rspamd's maps/) are kept, anything that would
// leave the directory is refused.
func managedRelPath(name string) (string, bool) {
	clean := path.Clean(strings.ReplaceAll(name, "\\", "/"))
	if clean == "." || path.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", false
	}
	return clean, true
}

// postgresSnapshotSQL is one consolidated query returning a single JSON object
// with the core Postgres metrics. The agent runs it via psql and ships the JSON;
// robin-admin parses it (buildPostgresSnapshotFromRaw). Kept to primary-safe
// catalog reads so it works on a replica too.
const postgresSnapshotSQL = `SELECT json_build_object('versionNum',current_setting('server_version_num'),'maxConnections',current_setting('max_connections'),'dbSize',pg_database_size(current_database()),'db',(SELECT row_to_json(t) FROM (SELECT SUM(xact_commit) xact_commit,SUM(xact_rollback) xact_rollback,SUM(blks_hit) blks_hit,SUM(blks_read) blks_read,SUM(tup_returned) tup_returned,SUM(tup_fetched) tup_fetched,SUM(tup_inserted) tup_inserted,SUM(tup_updated) tup_updated,SUM(tup_deleted) tup_deleted,SUM(deadlocks) deadlocks,SUM(temp_files) temp_files,SUM(temp_bytes) temp_bytes,SUM(conflicts) conflicts FROM pg_stat_database WHERE datname IS NOT NULL) t),'activity',(SELECT COALESCE(json_agg(json_build_object('state',state,'wait_event_type',wait_event_type,'xact_start',xact_start,'state_change',state_change)),'[]'::json) FROM pg_stat_activity WHERE pid <> pg_backend_pid()),'deadTuples',(SELECT COALESCE(SUM(n_dead_tup),0) FROM pg_stat_user_tables))`

// httpGetText fetches a URL and returns the response body as text (for shipping
// endpoint output — Rspamd /metrics + /stat, Robin /metrics/prometheus — to
// robin-admin, which parses it). Non-2xx is an error so partial data isn't shipped.
func httpGetText(client *http.Client, url string, headers map[string]string) (string, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return string(body), nil
}

// clamdCommand runs a single clamd command over TCP (the `n`-prefixed,
// newline-terminated protocol) and returns the raw reply for robin-admin to
// parse. clamd closes the connection after a one-shot command's reply.
func clamdCommand(addr, cmd string) (string, error) {
	conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Write([]byte("n" + cmd + "\n")); err != nil {
		return "", err
	}
	out, err := io.ReadAll(conn)
	if err != nil {
		return "", err
	}
	return string(out), nil
}

// redisInfo runs the Redis INFO command over RESP (no redis-cli dependency) and
// returns the raw reply for robin-admin to parse.
func redisInfo(addr string) (string, error) {
	conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Write([]byte("INFO\r\n")); err != nil {
		return "", err
	}
	r := bufio.NewReader(conn)
	header, err := r.ReadString('\n')
	if err != nil {
		return "", err
	}
	header = strings.TrimRight(header, "\r\n")
	if len(header) == 0 || header[0] != '$' {
		return "", fmt.Errorf("unexpected INFO reply: %q", header)
	}
	n, err := strconv.Atoi(header[1:])
	if err != nil || n < 0 {
		return "", fmt.Errorf("bad bulk length: %q", header)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return "", err
	}
	return string(buf), nil
}

// newHTTPClient honors HTTP_PROXY, HTTPS_PROXY and NO_PROXY for Robin Admin
// only: the same client also asks services on the local network for metrics.
func newHTTPClient(adminURL string, insecure bool) *http.Client {
	admin, _ := url.Parse(adminURL)
	transport := &http.Transport{Proxy: func(req *http.Request) (*url.URL, error) {
		if admin == nil || req.URL.Host != admin.Host {
			return nil, nil
		}
		return http.ProxyFromEnvironment(req)
	}}
	if insecure {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // dev/self-signed suites
	}
	return &http.Client{Timeout: 15 * time.Second, Transport: transport}
}

// sendsInClear reports whether what the agent exchanges with Robin Admin
// leaves this host unencrypted.
func sendsInClear(adminURL string) bool {
	admin, err := url.Parse(adminURL)
	if err != nil || admin.Scheme != "http" {
		return false
	}
	ip := net.ParseIP(admin.Hostname())
	return admin.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback())
}

func loadState(path string) (state, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return state{}, false
	}
	var s state
	if err := json.Unmarshal(data, &s); err != nil || s.AgentID == "" || s.Credential == "" {
		return state{}, false
	}
	return s, true
}

func saveState(path string, s state) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, data)
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil {
		return ""
	}
	return h
}

// discover TCP-dials each configured probe; reachable targets are reported as
// discovered services. This is the thin, dependency-free Phase-1 discovery;
// richer detection (systemd units, config files) lands with later phases.
func discover(probes []probe) []discoveredService {
	out := make([]discoveredService, 0, len(probes))
	for _, p := range probes {
		conn, err := net.DialTimeout("tcp", p.addr, 2*time.Second)
		if err != nil {
			continue
		}
		_ = conn.Close()
		out = append(out, discoveredService{ServiceType: p.serviceType, Detail: p.addr, Source: "tcp-probe"})
	}
	return out
}

func postJSON(client *http.Client, url string, headers map[string]string, body any, out any) (int, error) {
	return postJSONContext(context.Background(), client, url, headers, body, out)
}

func postJSONContext(ctx context.Context, client *http.Client, url string, headers map[string]string, body any, out any) (int, error) {
	buf, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		_ = json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode, nil
}

type apiEnvelope struct {
	Success bool            `json:"success"`
	Error   string          `json:"error"`
	Data    json.RawMessage `json:"data"`
}

// errEnrollmentRefused marks an enrollment Robin Admin answered with a no: the
// same token gets the same answer.
var errEnrollmentRefused = errors.New("enrollment refused")

func enroll(client *http.Client, c config) (state, error) {
	if c.agentID == "" || c.enrollmentToken == "" {
		return state{}, fmt.Errorf("no stored credential and no ROBIN_AGENT_ID/ROBIN_ENROLLMENT_TOKEN to enroll with — create an agent in robin-admin and set them")
	}
	body := map[string]any{
		"agentId":         c.agentID,
		"enrollmentToken": c.enrollmentToken,
		"hostname":        hostname(),
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"agentVersion":    agentVersion,
		"discovered":      discover(c.probes),
	}
	var env apiEnvelope
	code, err := postJSON(client, c.adminURL+"/api/fleet/agent/enroll", nil, body, &env)
	if err != nil {
		return state{}, err
	}
	if code >= 400 && code < 500 && code != http.StatusRequestTimeout && code != http.StatusTooManyRequests {
		return state{}, fmt.Errorf("%w (HTTP %d): the token is used, expired or for another agent", errEnrollmentRefused, code)
	}
	if code < 200 || code >= 300 || !env.Success {
		return state{}, fmt.Errorf("enroll failed (HTTP %d): %s", code, env.Error)
	}
	var data struct {
		AgentID    string `json:"agentId"`
		Credential string `json:"credential"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil {
		return state{}, err
	}
	if data.Credential == "" {
		return state{}, fmt.Errorf("enroll succeeded but no credential returned")
	}
	return state{AgentID: data.AgentID, Credential: data.Credential}, nil
}

// identityFinder looks for the identity the environment names, for an agent
// that has one already: with the credential given for it, or by enrolling with
// the token.
type identityFinder struct {
	client *http.Client
	c      config
	// refused: Robin Admin answered the token with a no, so it is not sent
	// again until the agent restarts.
	refused bool
	problem string // the last one logged
}

// find returns another identity for the agent to go on as, once Robin Admin
// has accepted a heartbeat from it. Until then the agent keeps the one it has:
// one rejection may be Robin Admin's fault, not the credential's. It looks only
// when the current credential was rejected, or is another agent's than the one
// the environment names.
func (f *identityFinder) find(current state, gate *sshGate, rejected bool) (state, bool) {
	if f.c.agentID == "" || (f.c.credential == "" && f.c.enrollmentToken == "") || (!rejected && f.c.agentID == current.AgentID) {
		return state{}, false
	}
	next, err := f.accepted(current, gate)
	if err != nil {
		if problem := err.Error(); problem != f.problem {
			log.Printf("robin-agent: could not go on as agent %s with another credential: %v", f.c.agentID, err)
			f.problem = problem
		}
		return state{}, false
	}
	f.problem = ""
	return next, true
}

func (f *identityFinder) accepted(current state, gate *sshGate) (state, error) {
	candidates := []state{{AgentID: f.c.agentID, Credential: f.c.credential}}
	if enrolled, ok := loadState(enrolledPath(f.c.statePath)); ok {
		candidates = append(candidates, enrolled)
	}
	for _, id := range candidates {
		if id.Credential == "" || id.AgentID != f.c.agentID || (id.AgentID == current.AgentID && id.Credential == current.Credential) {
			continue
		}
		if _, err := heartbeat(f.client, f.c, id, nil, gate); err == nil {
			return id, nil
		} else if !errors.Is(err, errCredentialRejected) {
			return state{}, err
		}
	}
	if f.refused || f.c.enrollmentToken == "" {
		return state{}, errors.New("Robin Admin accepts none that is configured; create a new token under Fleet > Agents")
	}
	id, err := enroll(f.client, f.c)
	if err != nil {
		f.refused = errors.Is(err, errEnrollmentRefused)
		return state{}, err
	}
	// The token is used now, so what it gave must outlive a restart.
	if err := saveState(enrolledPath(f.c.statePath), id); err != nil {
		log.Printf("robin-agent: warning: could not persist the new credential: %v", err)
	}
	if _, err := heartbeat(f.client, f.c, id, nil, gate); err != nil {
		return state{}, err
	}
	return id, nil
}

// enrolledPath keeps the identity an enrollment gave beside the state file
// until Robin Admin accepts a heartbeat from it.
func enrolledPath(statePath string) string { return statePath + ".enrolled" }

// goOnAs is the state with another identity. What was applied on this host is
// kept, but a different agent's reports are not: it applies each config again
// and reports it, as Robin Admin holds no status from it.
func (s state) goOnAs(id state) state {
	if id.AgentID != s.AgentID {
		s.LastApplied, s.SuccessReports = nil, nil
	}
	s.AgentID, s.Credential = id.AgentID, id.Credential
	return s
}

type heartbeatReply struct {
	ProbeEnabled  bool   `json:"probeEnabled"`
	SSHAccessEtag string `json:"sshAccessEtag"`
}

var errCredentialRejected = errors.New("credential rejected (HTTP 401) — re-enrollment required")

func heartbeat(client *http.Client, c config, s state, reports map[string]serviceReport, gate *sshGate) (heartbeatReply, error) {
	body := map[string]any{
		"services":             reports,
		"agentId":              s.AgentID,
		"agentVersion":         agentVersion,
		"clientTime":           time.Now().UTC().Format(time.RFC3339Nano),
		"probeProtocolVersion": 1,
		"hostname":             hostname(),
		"os":                   runtime.GOOS,
		"arch":                 runtime.GOARCH,
		"discovered":           discover(c.probes),
		"sshGate":              gate.report(),
	}
	headers := map[string]string{
		"Authorization":    "Bearer " + s.Credential,
		"X-Robin-Agent-Id": s.AgentID,
	}
	var env apiEnvelope
	code, err := postJSON(client, c.adminURL+"/api/fleet/agent/heartbeat", headers, body, &env)
	if err != nil {
		return heartbeatReply{}, err
	}
	if code == http.StatusUnauthorized {
		return heartbeatReply{}, errCredentialRejected
	}
	if code < 200 || code >= 300 || !env.Success {
		return heartbeatReply{}, fmt.Errorf("heartbeat failed (HTTP %d): %s", code, env.Error)
	}
	var data heartbeatReply
	if err := json.Unmarshal(env.Data, &data); err != nil {
		return heartbeatReply{}, fmt.Errorf("heartbeat response was invalid: %w", err)
	}
	return data, nil
}

// ── Config apply (Phase 2) ──────────────────────────────────────────────────
// The agent is a thin executor: robin-admin renders the config; the agent pulls
// the manifest + files for services it owns, writes the rendered text files to
// the service's config directory, then validates + reloads. It never renders.

type ownedService struct {
	ServiceID   string `json:"serviceId"`
	ServiceType string `json:"serviceType"`
	Name        string `json:"name"`
	Enabled     bool   `json:"enabled"`
	// Per-axis responsibilities set by robin-admin. A metrics agent does all
	// three; a logs-only log agent does logs alone (metrics stay direct).
	CollectMetrics bool `json:"collectMetrics"`
	CollectConfig  bool `json:"collectConfig"`
	CollectLogs    bool `json:"collectLogs"`
}

type manifestFile struct {
	FileName    string `json:"fileName"`
	PayloadKind string `json:"payloadKind"`
	Sha256      string `json:"sha256"`
}

type serviceManifest struct {
	ServiceID   string         `json:"serviceId"`
	ServiceType string         `json:"serviceType"`
	Sha256      string         `json:"sha256"`
	Files       []manifestFile `json:"files"`
}

type configFile struct {
	FileName    string          `json:"fileName"`
	PayloadKind string          `json:"payloadKind"`
	Payload     json.RawMessage `json:"payload"`
	Sha256      string          `json:"sha256"`
}

// Per-service-type apply recipe: where rendered text files land, and how to
// validate + reload. Directories are prefixed with ROBIN_AGENT_MANAGED_ROOT.
type applyRecipe struct {
	targetDir string
	// postconf: Postfix has no include directive, so the `key = value` lines of
	// each rendered *.cf file are applied to main.cf with `postconf -e`.
	postconf bool
	validate [][]string
	reload   [][]string
	// restart: the service reads its config only at start, so each container
	// is restarted in turn, and the next only once ready answers in the last.
	restart bool
	// ready returns the command that answers once the service does, given
	// the readyFile a container runs on; with nil, from that file in the
	// container.
	readyFile string
	ready     func(conf []byte) []string
}

// clamdPing pings clamd on its local socket, then on each address it listens
// on for TCP, given as arguments: the local socket, the port, then the
// addresses clamd.conf names, none for all. Only listeners in the container's
// own network count, read from /proc/net/tcp: a name such as a shared alias can
// answer from another container. clamd that cannot listen on one address
// serves on the others, so it needs a listener for each. clamdscan, which comes
// with clamd, pings, so the check needs no other tool.
const clamdPing = `set -e
local=$1 port=$2
shift 2
if [ -z "$local" ] && [ -z "$port" ]; then
	echo "clamd.conf has no LocalSocket or TCPSocket" >&2
	exit 1
fi
conf=$(mktemp)
trap 'rm -f "$conf"' EXIT
if [ -n "$local" ]; then
	printf 'LocalSocket %s\n' "$local" > "$conf"
	clamdscan --config-file="$conf" --ping 1
fi
[ -n "$port" ] || exit 0
net=${PROC_NET:-/proc/net}
listening=$(awk -v port="$(printf ':%04X' "$port")" '$4 == "0A" && substr($2, length($2) - 4) == port { print $2 }' "$net/tcp" "$net/tcp6" 2>/dev/null || true)
want=$#
[ "$want" -gt 0 ] || want=1
got=$(printf '%s\n' "$listening" | grep -c . || true)
if [ "$got" -lt "$want" ]; then
	echo "clamd listens on TCP port $port on $got of $want address(es) in this container" >&2
	exit 1
fi
for listener in $listening; do
	address=${listener%:*}
	if [ ${#address} -eq 8 ]; then
		address=$(printf '%d.%d.%d.%d' $(echo "$address" | sed 's/\(..\)\(..\)\(..\)\(..\)/0x\4 0x\3 0x\2 0x\1/'))
		[ "$address" != 0.0.0.0 ] || address=127.0.0.1
	else
		address=$(echo "$address" | sed 's/\(..\)\(..\)\(..\)\(..\)/\4\3\2\1/g; s/\(....\)/\1:/g; s/:$//')
		case $address in *[!0:]*) ;; *) address=::1 ;; esac
	fi
	printf 'TCPSocket %s\nTCPAddr %s\n' "$port" "$address" > "$conf"
	clamdscan --config-file="$conf" --ping 1
done`

// clamdPingFile is clamdPing reading where to ping from the clamd.conf given
// as $1.
const clamdPingFile = `f=$1
set -- "$(awk '$1 == "LocalSocket" { print $2; exit }' "$f")" "$(awk '$1 == "TCPSocket" { print $2; exit }' "$f")" $(awk '$1 == "TCPAddr" { print $2 }' "$f")
` + clamdPing

// pingClamd pings clamd where a clamd.conf has it listen. Before a restart
// clamd still listens where its previous config said, so the agent pings
// from the config a container runs on; with nil, from its clamd.conf.
func pingClamd(conf []byte) []string {
	if conf == nil {
		return []string{"sh", "-c", clamdPingFile, "clamd-ping", "/etc/clamav/clamd.conf"}
	}
	local, port, addresses := clamdListeners(conf)
	return append([]string{"sh", "-c", clamdPing, "clamd-ping", local, port}, addresses...)
}

// clamdListeners reads where a clamd.conf has clamd listen, as clamd does:
// the first LocalSocket and TCPSocket, and every TCPAddr.
func clamdListeners(conf []byte) (local, port string, addresses []string) {
	for _, line := range strings.Split(string(conf), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch {
		case fields[0] == "LocalSocket" && local == "":
			local = fields[1]
		case fields[0] == "TCPSocket" && port == "":
			port = fields[1]
		case fields[0] == "TCPAddr":
			addresses = append(addresses, fields[1])
		}
	}
	return local, port, addresses
}

// applyTargetTimeout is the time each container, or host, of a service has to
// take its files and check and reload them, and again to have the previous
// ones put back. Tests shorten it.
var applyTargetTimeout = 30 * time.Second

// restartTimeout bounds how long a restarted container has to answer its
// ready command: clamd loads its signatures again first.
var restartTimeout = 5 * time.Minute

// readyInterval is the wait between ready checks. Tests shorten it.
var readyInterval = 2 * time.Second

// After a failed restart the same config waits restartRetryMin before it is
// tried again, doubling up to restartRetryMax: a clamd that is still fetching
// its signatures, or that a config keeps from starting, is left alone.
var (
	restartRetryMin = 5 * time.Minute
	restartRetryMax = time.Hour
)

var applyRecipes = map[string]applyRecipe{
	"dovecot": {targetDir: "/etc/dovecot/conf.d", validate: [][]string{{"doveconf", "-n"}}, reload: [][]string{{"doveadm", "reload"}}},
	"rspamd":  {targetDir: "/etc/rspamd/local.d", validate: [][]string{{"rspamadm", "configtest"}}, reload: [][]string{{"rspamadm", "control", "reload"}}},
	"postfix": {targetDir: "/etc/postfix", postconf: true, validate: [][]string{{"postfix", "check"}}, reload: [][]string{{"postfix", "reload"}}},
	// clamd and freshclam refuse to start on an option they do not know, and
	// --version reads the config first.
	"clamav": {targetDir: "/etc/clamav", validate: [][]string{{"clamd", "--version"}, {"freshclam", "--version"}}, restart: true, readyFile: "clamd.conf", ready: pingClamd},
	"robin":  {targetDir: "/usr/local/robin/cfg"},
}

func agentGet(ctx context.Context, client *http.Client, url string, s state, out any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+s.Credential)
	req.Header.Set("X-Robin-Agent-Id", s.AgentID)
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		_ = json.NewDecoder(resp.Body).Decode(out)
	}
	return resp.StatusCode, nil
}

// applyResult is one config apply: the manifest sha, a status of ""
// (unchanged), "succeeded", or "failed" with a human message, and how many
// files were written.
type applyResult struct {
	manifestSha string
	status      string
	message     string
	files       int
	applied     []string          // the managed file names now in place
	containers  map[string]string // the ID of each container that has the config
	filesIn     map[string]string // the ID of each container the files were copied into
	// missed is the main.cf values stopped containers are still to be given.
	missed []unrestoredPostconf
	// restartFailed: a container was, or would have been, restarted and did
	// not answer, so the same config waits before it is tried again.
	restartFailed bool
	// stagedOnly: the files were only staged under the managed root, so the
	// service does not have them yet.
	stagedOnly bool
	// unrestored is what this apply, or one before it, could not put back: the
	// service may hold another config than the last one reported applied.
	unrestored *unrestored
	// begun: the state on disk says this apply is under way (see saveApplying),
	// so it is saved again now that it is over.
	begun bool
}

// saveApplying records on disk, before an apply changes anything, that a
// service may hold any part of the new config: an agent killed before the apply
// is over then applies whatever is wanted in full when it starts again, removes
// the files of the new config that are not, and restarts the containers marked
// for one. It keeps no file contents. The state in memory stays as it is.
func saveApplying(c config, s state, serviceID string, tx *applyTx) {
	names := slices.Clone(s.AppliedFiles[serviceID])
	for _, name := range tx.names {
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	left := unrestored{}
	if s.Unrestored[serviceID] != nil {
		left = *s.Unrestored[serviceID]
	}
	left.Kept, left.Into = tx.kept, tx.into
	left.Postconf = append(slices.Clone(left.Postconf), tx.unsetting...)
	left.Restart = slices.Clone(left.Restart)
	for _, t := range tx.targets {
		if t.restart && !slices.Contains(left.Restart, t.id) {
			left.Restart = append(left.Restart, t.id)
		}
	}
	// Maps are printed in order, so this changes only with what is recorded.
	record := fmt.Sprint(names, left.Kept, left.Into, left.Postconf, left.Restart)
	if record == tx.recorded {
		return
	}
	s.AppliedFiles = maps.Clone(s.AppliedFiles)
	if s.AppliedFiles == nil {
		s.AppliedFiles = map[string][]string{}
	}
	s.AppliedFiles[serviceID] = names
	s.LastApplied, s.SuccessReports, s.Unrestored = maps.Clone(s.LastApplied), maps.Clone(s.SuccessReports), maps.Clone(s.Unrestored)
	delete(s.LastApplied, serviceID)
	delete(s.SuccessReports, serviceID)
	if s.Unrestored == nil {
		s.Unrestored = map[string]*unrestored{}
	}
	s.Unrestored[serviceID] = &left
	if err := saveState(c.statePath, s); err != nil {
		log.Printf("robin-agent: warning: could not persist state: %v", err)
		return
	}
	tx.recorded = record
}

// stagesOnly reports whether the agent only stages a service's config under
// the managed root: nothing is copied into a container, validated or reloaded.
func (c config) stagesOnly(serviceID string) bool {
	return c.applyOnly && !c.applyServices[serviceID]
}

func applyService(parent context.Context, client *http.Client, c config, s state, svc ownedService) applyResult {
	tx := &applyTx{missed: s.MissedPostconf[svc.ServiceID]}
	if left := s.Unrestored[svc.ServiceID]; left != nil {
		pending := *left
		tx.left = &pending
		tx.kept = maps.Clone(left.Kept)
	}
	result := applyManifest(parent, client, c, s, svc, tx)
	if result.status != "succeeded" {
		result.unrestored = tx.left
	}
	result.begun, result.missed = tx.begun, tx.missed
	return result
}

func applyManifest(parent context.Context, client *http.Client, c config, s state, svc ownedService, tx *applyTx) applyResult {
	// Each replica copies, validates and reloads in turn, so each gets the time
	// one has, and, when a restart loads the config, the time to answer before
	// it and to start again after.
	perTarget := applyTargetTimeout
	if applyRecipes[svc.ServiceType].restart {
		perTarget += 2 * restartTimeout
	}
	ctx, cancel := context.WithTimeout(parent, perTarget*time.Duration(1+len(c.execReplicas[svc.ServiceID])))
	defer cancel()
	base := c.adminURL + "/api/fleet/agent/services/" + url.PathEscape(svc.ServiceID)

	var menv apiEnvelope
	code, err := agentGet(ctx, client, base+"/manifest", s, &menv)
	if err != nil || code < 200 || code >= 300 || !menv.Success {
		return applyResult{status: "failed", message: fmt.Sprintf("manifest fetch failed (HTTP %d)", code)}
	}
	var man serviceManifest
	if err := json.Unmarshal(menv.Data, &man); err != nil {
		return applyResult{status: "failed", message: "manifest decode failed"}
	}
	if b, ok := s.RestartBackoff[svc.ServiceID]; ok && b.Sha == man.Sha256 && time.Now().Before(b.Until) {
		return applyResult{manifestSha: man.Sha256} // waits after a failed restart
	}

	recipe, ok := applyRecipes[man.ServiceType]
	if !ok {
		// No file-based apply recipe for this type — e.g. redis/postgres apply
		// config over their own protocol via robin-admin (direct mode), not by
		// dropping files. Skip config apply rather than reporting a failure.
		return applyResult{manifestSha: man.Sha256}
	}

	stagesOnly := c.stagesOnly(svc.ServiceID)
	// Over ssh the agent can run commands on the service's host but has no way
	// to put files there; refuse rather than report files it never delivered.
	prefixes := append([]string{c.execPrefix[svc.ServiceID]}, c.execReplicas[svc.ServiceID]...)
	if slices.ContainsFunc(prefixes, isSSHPrefix) && !stagesOnly {
		return applyResult{manifestSha: man.Sha256, status: "failed", message: "config files cannot be delivered over ssh; run the agent on the service's host or next to its container"}
	}
	unchanged := tx.left == nil && man.Sha256 != "" && s.LastApplied[svc.ServiceID] == man.Sha256
	if unchanged && (stagesOnly || !slices.ContainsFunc(prefixes, func(p string) bool { _, container := containerExecTarget(p); return container != "" })) {
		return applyResult{manifestSha: man.Sha256} // already applied
	}

	// A service reached with `docker exec` reads its config from the
	// container's filesystem, not the agent's, so each file is also copied in,
	// and into each replica's container. Apply-only (staging) mode leaves the
	// containers alone.
	if stagesOnly {
		prefixes = prefixes[:1]
	}
	// The IDs of containers that are down, kept while the config is unchanged.
	containers, filesIn := map[string]string{}, map[string]string{}
	var recreated []string
	for i, prefix := range prefixes {
		target := &applyTarget{name: prefixName(prefix), running: true, execArgv: func(argv []string) []string { return prefixArgv(prefix, argv) }}
		if cli, container := containerExecTarget(prefix); container != "" && !stagesOnly {
			info, err := containerState(ctx, prefix)
			if err == nil && info.exists && !info.running {
				tx.stopped = append(tx.stopped, info.id)
			}
			// An unchanged config waits for a container that is down: one
			// recreated meanwhile is given it again once it runs.
			switch {
			case err != nil && unchanged:
				// Applied already: a runtime that does not answer for a moment
				// is no failed apply. It is checked again next cycle.
				log.Printf("robin-agent: %s: %v", svc.ServiceID, err)
				return applyResult{manifestSha: man.Sha256}
			case err != nil:
				return applyResult{manifestSha: man.Sha256, status: "failed", message: err.Error()}
			case !info.exists && i == 0 && !unchanged:
				return applyResult{manifestSha: man.Sha256, status: "failed", message: "container " + container + " does not exist"}
			case !info.running && i == 0 && !unchanged:
				return applyResult{manifestSha: man.Sha256, status: "failed", message: "container " + container + " is not running"}
			case !info.exists:
				continue
			case !info.running && unchanged:
				if id, ok := s.AppliedContainers[svc.ServiceID][container]; ok {
					containers[container] = id
				}
				if id, ok := s.FilesIn[svc.ServiceID][container]; ok {
					filesIn[container] = id
				}
				continue
			}
			target.cli, target.container, target.running, target.id = cli, container, info.running, info.id
			// A container recreated since the last apply is back on its
			// image's config: the files go into every running container
			// again, and each one that did not have them all restarts.
			if s.AppliedContainers[svc.ServiceID][container] != info.id {
				recreated = append(recreated, container)
			}
		}
		tx.targets = append(tx.targets, target)
	}
	if unchanged && len(recreated) == 0 {
		return applyResult{manifestSha: man.Sha256} // already applied
	}
	if err := tx.finishRollback(ctx); err != nil {
		return applyResult{manifestSha: man.Sha256, status: "failed", message: err.Error()}
	}
	if tx.left != nil {
		for _, t := range tx.targets {
			t.restart = t.running && t.id != "" && slices.Contains(tx.left.Restart, t.id)
		}
	}
	copyIn := slices.ContainsFunc(tx.targets, func(t *applyTarget) bool { return t.container != "" })
	readyDirs := map[string]bool{}
	// Who Robin runs as on this host, found once the first key is written.
	var hostKeyOwner *fileOwner
	failed := func(message string) applyResult {
		if note := tx.rollback(); note != "" {
			message += "; " + note
		}
		return applyResult{manifestSha: man.Sha256, status: "failed", message: message}
	}

	// Fetch every file before changing anything on disk.
	type managedFile struct{ rel, content string }
	var files []managedFile
	for _, f := range man.Files {
		if err := ctx.Err(); err != nil {
			return applyResult{manifestSha: man.Sha256, status: "failed", message: err.Error()}
		}
		if f.PayloadKind != "text" {
			continue // JSON payloads are managed-values metadata, not written to disk
		}
		var fenv apiEnvelope
		code, err := agentGet(ctx, client, base+"/files/"+url.PathEscape(f.FileName), s, &fenv)
		if err != nil || code < 200 || code >= 300 || !fenv.Success {
			return applyResult{manifestSha: man.Sha256, status: "failed", message: fmt.Sprintf("file %s fetch failed (HTTP %d)", f.FileName, code)}
		}
		var cf configFile
		if err := json.Unmarshal(fenv.Data, &cf); err != nil {
			return applyResult{manifestSha: man.Sha256, status: "failed", message: "file decode failed: " + f.FileName}
		}
		var content string
		if err := json.Unmarshal(cf.Payload, &content); err != nil {
			continue // not a string payload; skip defensively
		}
		rel, ok := managedRelPath(f.FileName)
		if !ok {
			return applyResult{manifestSha: man.Sha256, status: "failed", message: "refusing file outside the config directory: " + f.FileName}
		}
		files = append(files, managedFile{rel: rel, content: content})
	}

	// A container the agent copied nothing into since it was created has only
	// its image's files.
	if err := tx.keepImageFiles(ctx, s, svc.ServiceID, func(name string) (string, string, bool) {
		rel, ok := managedRelPath(name)
		return filepath.Join(c.managedRoot, recipe.targetDir, filepath.FromSlash(rel)), path.Join(recipe.targetDir, rel), ok
	}); err != nil {
		return applyResult{manifestSha: man.Sha256, status: "failed", message: err.Error()}
	}
	tx.begun = true
	tx.record = func() { saveApplying(c, s, svc.ServiceID, tx) }
	tx.record()

	written := 0
	applied := make([]string, 0, len(files))
	current := map[string]bool{}
	var postconfArgs []string
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return failed(err.Error())
		}
		target := filepath.Join(c.managedRoot, recipe.targetDir, filepath.FromSlash(f.rel))
		destPath := ""
		if copyIn {
			destPath = path.Join(recipe.targetDir, f.rel)
		}
		if err := tx.backup(ctx, target, destPath); err != nil {
			return failed("backup failed: " + err.Error())
		}
		if recipe.restart {
			tx.restartWhere(func(_ string, had containerFile) bool {
				return !had.existed || !bytes.Equal(had.content, []byte(f.content))
			})
		}
		tx.claim(f.rel, slices.Contains(s.AppliedFiles[svc.ServiceID], f.rel))
		if f.rel == recipe.readyFile {
			for _, t := range tx.targets {
				t.newConf = []byte(f.content)
				if file := tx.backups[len(tx.backups)-1].inContainer[t.container]; file.existed {
					t.previousConf = file.content
				}
			}
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return failed("mkdir failed: " + err.Error())
		}
		robinKey := isRobinKeyFile(man.ServiceType, f.rel)
		rspamdKey := !robinKey && isPrivateKeyFile(f.rel)
		mode := os.FileMode(0o644)
		if robinKey {
			mode = 0o600
		}
		if rspamdKey {
			if err := writePrivateKey(target, []byte(f.content), copyIn); err != nil {
				return failed("write failed: " + err.Error())
			}
		} else if err := writeManagedFile(target, []byte(f.content), mode, !robinKey); err != nil {
			return failed("write failed: " + err.Error())
		}
		tx.overwritten(f.rel, "")
		switch {
		case robinKey:
			// Staged files are the agent's own; copied ones are given to
			// Robin's user as they go into its container.
			if copyIn || stagesOnly {
				break
			}
			if hostKeyOwner == nil {
				owner, err := hostRobinKeyOwner(ctx, svc.ServiceID)
				if err != nil {
					return failed(err.Error())
				}
				hostKeyOwner = &owner
			}
			if err := placeRobinKeyOnHost(target, *hostKeyOwner); err != nil {
				return failed(err.Error())
			}
		}
		for _, t := range tx.targets {
			if t.container == "" {
				continue
			}
			// Only when there is something to copy: a config dir mounted
			// read-only must not fail an apply that writes nothing.
			if dir := path.Dir(destPath); !readyDirs[t.container+":"+dir] {
				if err := ensureContainerDir(ctx, t.cli, t.container, dir); err != nil {
					return failed(err.Error())
				}
				readyDirs[t.container+":"+dir] = true
			}
			dest := t.container + ":" + destPath
			switch {
			case robinKey:
				if err := copyRobinKeyIn(ctx, t, target, destPath, svc.ServiceID); err != nil {
					return failed(err.Error())
				}
			case rspamdKey:
				if err := copyPrivateKeyIn(ctx, t, []byte(f.content), destPath, tx.backups[len(tx.backups)-1].inContainer[t.container]); err != nil {
					return failed(fmt.Sprintf("%s cp %s failed: %v", t.cli, dest, err))
				}
			default:
				if _, err := runContainerCommand(ctx, []string{t.cli, "cp", target, dest}); err != nil {
					return failed(fmt.Sprintf("%s cp %s failed: %v", t.cli, dest, err))
				}
			}
			tx.overwritten(f.rel, t.container)
		}
		written++
		applied = append(applied, f.rel)
		current[f.rel] = true
		if recipe.postconf && strings.HasSuffix(f.rel, ".cf") {
			postconfArgs = append(postconfArgs, postconfSettings(f.content)...)
		}
	}

	// A key a removed .cf file set is dropped from main.cf unless a current
	// file still sets it.
	stillSet := map[string]bool{}
	for _, key := range postconfKeys(postconfArgs) {
		stillSet[key] = true
	}

	// Files dropped from the manifest are deleted, so a retired file or DKIM
	// key is no longer loaded. Only files this agent wrote before are touched.
	removed := 0
	for _, name := range s.AppliedFiles[svc.ServiceID] {
		rel, ok := managedRelPath(name)
		if !ok || current[rel] {
			continue
		}
		target := filepath.Join(c.managedRoot, recipe.targetDir, filepath.FromSlash(rel))
		destPath := ""
		if copyIn {
			destPath = path.Join(recipe.targetDir, rel)
		}
		if err := tx.backup(ctx, target, destPath); err != nil {
			return failed("backup failed: " + err.Error())
		}
		// It may be gone from here and still be in a container, when the agent
		// was killed between the two.
		content, found := tx.written(rel)
		if !found {
			tx.backups = tx.backups[:len(tx.backups)-1] // already gone; nothing to restore
			continue
		}
		if recipe.restart {
			tx.restartWhere(func(container string, had containerFile) bool {
				return had.existed && !slices.Contains(tx.kept[rel], container)
			})
		}
		if recipe.postconf && strings.HasSuffix(rel, ".cf") {
			keys := slices.DeleteFunc(postconfKeys(postconfSettings(string(content))), func(key string) bool { return stillSet[key] })
			// Recorded, as nothing tells which keys these were once the file is
			// gone. A stopped container is to be rid of them once it runs.
			for _, t := range tx.targets {
				if len(keys) == 0 || stagesOnly || !tx.hasKeysOf(rel, s.FilesIn[svc.ServiceID], t) {
					continue
				}
				tx.unsetting = append(tx.unsetting, unrestoredPostconf{Target: t.name, ContainerID: t.id, Unset: keys})
				for _, key := range keys {
					if t.running && !slices.Contains(t.unset, key) {
						t.unset = append(t.unset, key)
					}
				}
			}
		}
		tx.record()
		if !slices.Contains(tx.kept[rel], "") {
			if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
				return failed("remove failed: " + err.Error())
			}
		}
		for _, t := range tx.targets {
			if t.container == "" || slices.Contains(tx.kept[rel], t.container) {
				continue
			}
			if err := removeInContainer(ctx, t.cli, t.container, destPath); err != nil {
				return failed(fmt.Sprintf("removing %s from %s failed: %v", destPath, t.container, err))
			}
		}
		removed++
	}

	if err := ctx.Err(); err != nil {
		return failed(err.Error())
	}
	summary := fmt.Sprintf("%d file(s)", written)
	if removed > 0 {
		summary += fmt.Sprintf(" written, %d removed", removed)
	}
	if stagesOnly {
		return applyResult{manifestSha: man.Sha256, status: "succeeded", message: fmt.Sprintf("%s staged under %s (reload skipped: apply-only)", summary, recipe.targetDir), files: written, applied: applied, stagedOnly: true}
	}

	// Each step runs on every running target before the next, so a config one
	// replica rejects is reloaded nowhere.
	running := slices.DeleteFunc(slices.Clone(tx.targets), func(t *applyTarget) bool { return !t.running })
	stepFailed := func(t *applyTarget, step string, err error) applyResult {
		message := applyStepError(step, man.ServiceType, err)
		if t.name != prefixName(prefixes[0]) {
			message = t.name + ": " + message
		}
		return failed(message)
	}
	for _, t := range running {
		if err := t.rememberPostconf(ctx, append(postconfKeys(postconfArgs), t.unset...)); err != nil {
			return stepFailed(t, "postconf", err)
		}
	}
	steps := [][]string{}
	if len(postconfArgs) > 0 {
		steps = append(steps, append([]string{"postconf", "-e"}, postconfArgs...))
	}
	for _, t := range running {
		if len(t.unset) == 0 {
			continue
		}
		cmd := append([]string{"postconf", "-X"}, t.unset...)
		if out, err := runApplyCommand(ctx, t.execArgv(cmd)); err != nil {
			return stepFailed(t, cmd[0], commandError(out, err))
		}
	}
	steps = append(append(steps, recipe.validate...), recipe.reload...)
	for i, cmd := range steps {
		if len(cmd) == 0 {
			continue
		}
		tx.reloaded = i >= len(steps)-len(recipe.reload)
		for _, t := range running {
			if out, err := runApplyCommand(ctx, t.execArgv(cmd)); err != nil {
				return stepFailed(t, cmd[0], commandError(out, err))
			}
		}
	}

	// One container at a time, so a service with replicas keeps answering. A
	// container that does not come back stops the rollout: the previous config
	// goes back, and the containers already restarted start on it again.
	var ready func(*applyTarget) []string
	if recipe.ready != nil {
		ready = func(t *applyTarget) []string { return recipe.ready(t.runsOn()) }
	}
	var restarted []*applyTarget
	var restartedNames []string
	for _, t := range tx.targets {
		if !t.restart {
			continue
		}
		unanswered := t
		err := readyToRestart(ctx, tx.targets, t, ready)
		if err == nil {
			t.onNewConf = true
			err = restartTarget(ctx, t, ready)
		} else {
			unanswered = nil // not restarted
		}
		if err != nil {
			message := t.name + ": " + err.Error()
			if note := tx.rollback(); note != "" {
				message += "; " + note
			}
			note, notRestarted := restartAgain(parent, unanswered, restarted, tx.targets, ready)
			if note != "" {
				message += "; " + note
			}
			for _, t := range notRestarted {
				if left := tx.notBack(); !slices.Contains(left.Restart, t.id) {
					left.Restart = append(left.Restart, t.id)
				}
			}
			return applyResult{manifestSha: man.Sha256, status: "failed", message: message, restartFailed: true}
		}
		restarted = append(restarted, t)
		restartedNames = append(restartedNames, t.name)
	}

	var message string
	switch {
	case len(recipe.reload) > 0:
		message = fmt.Sprintf("%s applied and reloaded", summary)
	case len(restarted) == 1 && len(running) == 1:
		// No other container answered meanwhile.
		message = fmt.Sprintf("%s applied; restarted %s, the only one running, so %s did not answer while it restarted; run a replica to keep it answering", summary, restartedNames[0], man.ServiceType)
	case len(restarted) > 0:
		message = fmt.Sprintf("%s applied; restarted %s", summary, strings.Join(restartedNames, ", "))
	case recipe.restart && copyIn:
		message = fmt.Sprintf("%s applied; every running container had them already, so none restarted", summary)
	default:
		// clamd on a host, and Robin, read these files only at start.
		message = fmt.Sprintf("%s written; restart %s to load them", summary, man.ServiceType)
	}
	var also []string
	for _, t := range tx.targets {
		switch {
		case t.name == prefixName(prefixes[0]):
		case !t.running:
			also = append(also, t.name+" (stopped)")
		case !slices.Contains(restarted, t):
			also = append(also, t.name)
		}
	}
	if len(also) > 0 {
		message += "; also in " + strings.Join(also, ", ")
	}
	switch {
	case unchanged && s.AppliedContainers[svc.ServiceID] == nil:
		message += "; given again to " + strings.Join(recreated, ", ") + ", which this agent had no record of"
	case unchanged:
		message += "; " + strings.Join(recreated, ", ") + " recreated since the last apply"
	}
	// A stopped container that missed main.cf changes is not recorded, so it
	// is given them once it runs.
	missedSteps := len(postconfArgs) > 0
	for _, p := range tx.unsetting {
		if p.ContainerID != "" && slices.Contains(tx.stopped, p.ContainerID) {
			tx.missed = append(tx.missed, p)
		}
	}
	for _, t := range tx.targets {
		if t.container == "" {
			continue
		}
		filesIn[t.container] = t.id
		waits := slices.ContainsFunc(tx.missed, func(p unrestoredPostconf) bool { return p.ContainerID == t.id })
		if t.running || (!missedSteps && !waits) {
			containers[t.container] = t.id
		}
	}
	return applyResult{manifestSha: man.Sha256, status: "succeeded", message: message, files: written, applied: applied, containers: containers, filesIn: filesIn}
}

// restartTarget restarts a target's container and waits until ready answers
// in it.
func restartTarget(ctx context.Context, t *applyTarget, ready func(*applyTarget) []string) error {
	if _, err := runContainerCommand(ctx, []string{t.cli, "restart", t.container}); err != nil {
		return fmt.Errorf("%s restart failed: %v", t.cli, err)
	}
	if err := waitReady(ctx, t, ready); err != nil {
		return fmt.Errorf("no answer after a restart: %w", err)
	}
	return nil
}

// waitReady waits until ready answers in a target, for up to restartTimeout.
func waitReady(parent context.Context, t *applyTarget, ready func(*applyTarget) []string) error {
	if ready == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, restartTimeout)
	defer cancel()
	var last error
	for {
		out, err := runApplyCommand(ctx, t.execArgv(ready(t)))
		if err == nil {
			return nil
		}
		// The deadline cuts the last check short: report why the one before failed.
		if last == nil || ctx.Err() == nil {
			last = commandError(out, err)
		}
		select {
		case <-ctx.Done():
			if parent.Err() != nil {
				return fmt.Errorf("the apply ran out of time waiting: %v", last)
			}
			return fmt.Errorf("none within %s: %v", restartTimeout, last)
		case <-time.After(readyInterval):
		}
	}
}

// readyToRestart checks that restarting a target leaves the service
// answering: the target answers now, so it is not still starting, such as a
// clamd fetching its first signatures, and so does another running container
// of the service, if it has others.
func readyToRestart(ctx context.Context, targets []*applyTarget, t *applyTarget, ready func(*applyTarget) []string) error {
	if ready == nil {
		return nil
	}
	if err := waitReady(ctx, t, ready); err != nil {
		return fmt.Errorf("not restarted, as it does not answer yet: %w", err)
	}
	var others []string
	var last error
	for _, other := range targets {
		if other == t || other.container == "" || !other.running {
			continue
		}
		out, err := runApplyCommand(ctx, other.execArgv(ready(other)))
		if err == nil {
			return nil
		}
		others = append(others, other.name)
		last = commandError(out, err)
	}
	if len(others) == 0 {
		return nil
	}
	return fmt.Errorf("not restarted, as no other container answers (%s: %v)", strings.Join(others, ", "), last)
}

// restartAgain starts on the restored config the containers a failed rollout
// restarted, and returns a note for the status message. The one that failed
// goes first: it does not answer, so restarting it costs nothing. The others
// answer on the new config; each restarts only once the service answers
// without it, so none is left without a container answering. It also returns
// those that were not restarted, or did not answer again.
func restartAgain(parent context.Context, failed *applyTarget, restarted, targets []*applyTarget, ready func(*applyTarget) []string) (string, []*applyTarget) {
	order := slices.Clone(restarted)
	slices.Reverse(order)
	if failed != nil {
		order = append([]*applyTarget{failed}, order...)
	}
	var done, notes []string
	var not []*applyTarget
	for i, t := range order {
		if parent.Err() != nil {
			notes = append(notes, "the agent stopped before restarting "+joinNames(order[i:]))
			not = append(not, order[i:]...)
			break
		}
		if t.restoreFailed {
			notes = append(notes, t.name+" not restarted, as its previous config is not all back")
			not = append(not, t)
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*restartTimeout+30*time.Second)
		var err error
		if t != failed {
			err = readyToRestart(ctx, targets, t, ready)
		}
		if err == nil {
			t.onNewConf = false
			err = restartTarget(ctx, t, ready)
		}
		cancel()
		if err != nil {
			notes = append(notes, fmt.Sprintf("could not restart %s (%v)", t.name, err))
			if rest := order[i+1:]; len(rest) > 0 {
				notes = append(notes, joinNames(rest)+" left running the new config")
			}
			not = append(not, order[i:]...)
			break
		}
		done = append(done, t.name)
	}
	if len(done) > 0 {
		notes = append([]string{"restarted " + strings.Join(done, ", ") + " on it"}, notes...)
	}
	return strings.Join(notes, "; "), not
}

func joinNames(targets []*applyTarget) string {
	names := make([]string, len(targets))
	for i, t := range targets {
		names[i] = t.name
	}
	return strings.Join(names, ", ")
}

// secretValue is a value after a name such as password, secret or token,
// which a config check can quote from the line it refuses.
var secretValue = regexp.MustCompile(`(?i)([\w.-]*(?:pass(?:word|wd|phrase)?|secret|token|credential)[\w.-]*["']?\s*(?:[=:]\s*|\s+))("[^"]*"|'[^']*'|[^\s,;}]+)`)

// commandError adds to a failed command's error what it printed, which says
// why, such as the option a config check refused. It goes to Admin in the
// status message, so values that look like secrets are left out.
func commandError(out []byte, err error) error {
	var lines []string
	for _, line := range strings.Split(string(out), "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, secretValue.ReplaceAllString(line, "${1}<redacted>"))
		}
	}
	reason := strings.Join(lines, " / ")
	if reason == "" {
		return err
	}
	if runes := []rune(reason); len(runes) > 300 {
		reason = string(runes[:300]) + "..."
	}
	return fmt.Errorf("%w: %s", err, reason)
}

func applyStepError(step, serviceType string, err error) string {
	var missing errToolMissing
	if errors.As(err, &missing) {
		return fmt.Sprintf("%s, so %s could not be validated or reloaded", missing.Error(), serviceType)
	}
	return fmt.Sprintf("%s failed: %v", step, err)
}

// ensureContainerDir makes sure dir exists in the container without running
// anything inside it: minimal images ship no mkdir (dovecot/dovecot 2.4), and
// some have no conf.d until something creates it (dovecot/dovecot 2.3).
// Copying an empty directory's contents creates a missing destination and
// leaves an existing one, and its ownership and mode, untouched.
func ensureContainerDir(ctx context.Context, cli, container, dir string) error {
	empty, err := os.MkdirTemp("", "robin-agent-dir-")
	if err != nil {
		return fmt.Errorf("temp dir: %v", err)
	}
	defer os.RemoveAll(empty)
	// A created destination takes this mode; MkdirTemp's 0700 would hide the
	// service's config from its unprivileged processes.
	if err := os.Chmod(empty, 0o755); err != nil {
		return fmt.Errorf("temp dir: %v", err)
	}
	if _, err := runContainerCommand(ctx, []string{cli, "cp", empty + "/.", container + ":" + dir}); err != nil {
		return fmt.Errorf("%s cp: creating %s in %s failed: %v", cli, dir, container, err)
	}
	return nil
}

// containerExecTarget reports the container CLI and container name when an
// exec prefix runs commands inside a container (`docker exec [flags] <name>`,
// or podman). The name is the prefix's last word, after any flags.
func containerExecTarget(prefix string) (cli, container string) {
	fields := strings.Fields(prefix)
	if len(fields) < 3 || fields[1] != "exec" {
		return "", ""
	}
	if name := filepath.Base(fields[0]); name != "docker" && name != "podman" {
		return "", ""
	}
	last := fields[len(fields)-1]
	if strings.HasPrefix(last, "-") {
		return "", ""
	}
	return fields[0], last
}

// postconfSettings returns the `key = value` settings of a rendered .cf file
// as `postconf -e` arguments, skipping comments and blank lines.
func postconfSettings(content string) []string {
	var out []string
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || !strings.Contains(line, "=") {
			continue
		}
		key, value, _ := strings.Cut(line, "=")
		out = append(out, strings.TrimSpace(key)+"="+strings.TrimSpace(value))
	}
	return out
}

// statusMetadata tells Robin Admin what an apply did. stagedOnly marks files
// that only reached the managed root, so a DKIM key there is not delivered.
func statusMetadata(result applyResult) map[string]any {
	metadata := map[string]any{"message": result.message}
	if result.stagedOnly {
		metadata["stagedOnly"] = true
	}
	return metadata
}

func statusReport(result applyResult, started, finished time.Time) map[string]any {
	body := map[string]any{
		"applyStartedAt":  started.UTC().Format(time.RFC3339),
		"applyFinishedAt": finished.UTC().Format(time.RFC3339),
		"applyStatus":     result.status,
		"manifestSha256":  result.manifestSha,
		"agentVersion":    agentVersion,
		"metadata":        statusMetadata(result),
	}
	if result.status == "succeeded" {
		body["appliedSha256"] = result.manifestSha
		body["appliedFileCount"] = result.files
	} else {
		body["applyError"] = result.message
	}
	return body
}

// postStatus sends an apply's report. settled is false when Robin Admin may
// take the same report later.
func postStatus(client *http.Client, c config, s state, serviceID string, body map[string]any) (settled bool) {
	headers := map[string]string{"Authorization": "Bearer " + s.Credential, "X-Robin-Agent-Id": s.AgentID}
	code, err := postJSON(client, c.adminURL+"/api/fleet/agent/services/"+url.PathEscape(serviceID)+"/status", headers, body, nil)
	if err != nil {
		log.Printf("robin-agent: report the config status of %s: %v", serviceID, err)
		return false
	}
	if code < 200 || code >= 300 {
		log.Printf("robin-agent: report the config status of %s: HTTP %d", serviceID, code)
	}
	return (code >= 200 && code < 300) || code == http.StatusBadRequest
}

// metricsSample pairs a request-body field with the command that produces its
// raw output. robin-admin parses the output; the agent stays a thin executor.
type metricsSample struct {
	field    string
	argv     []string
	combined bool
}

// Per-type raw metrics commands the agent runs locally. The first sample's
// binary must be present for the type to collect. Co-located exec-only types
// are listed here; network-reachable types stay direct and are polled by
// robin-admin.
var metricsCollectors = map[string][]metricsSample{
	"cyrus": {
		{field: "prometheus", argv: []string{"cat", "/var/lib/cyrus/config/stats/report.txt"}},
		{field: "proc", argv: []string{"cyr_info", "proc"}},
		{field: "version", argv: []string{"master", "-V"}, combined: true},
	},
	"dovecot": {
		{field: "statsDump", argv: []string{"doveadm", "stats", "dump"}},
		{field: "who", argv: []string{"doveadm", "who"}},
		// robin-admin renders config in the syntax of the reported version.
		{field: "version", argv: []string{"dovecot", "--version"}},
	},
	"postfix": {
		{field: "postqueue", argv: []string{"postqueue", "-j"}},
	},
}

func metricsObservationBody(body map[string]any, reachable bool, errorCode string) map[string]any {
	body["reachable"] = reachable
	if errorCode != "" {
		body["errorCode"] = errorCode
	}
	return body
}

// pushServiceMetrics runs the type's collector command(s) and ships the raw
// output to robin-admin, which parses and stores it.
func pushServiceMetrics(parent context.Context, client *http.Client, c config, s state, svc ownedService) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	headers := map[string]string{"Authorization": "Bearer " + s.Credential, "X-Robin-Agent-Id": s.AgentID}
	metricsURL := c.adminURL + "/api/fleet/agent/services/" + url.PathEscape(svc.ServiceID) + "/metrics"
	postObservation := func(body map[string]any, reachable bool, errorCode string) {
		if code, err := postJSONContext(parent, client, metricsURL, headers, metricsObservationBody(body, reachable, errorCode), nil); err == nil && code >= 200 && code < 300 {
			log.Printf("robin-agent: pushed metrics observation for %s (%s)", svc.ServiceID, svc.ServiceType)
		}
	}

	// Redis is collected over its own protocol (RESP INFO), not a shell command.
	if svc.ServiceType == "redis" {
		info, err := redisInfo(c.redisAddr)
		if err != nil {
			postObservation(map[string]any{}, false, "collection_failed")
			return
		}
		postObservation(map[string]any{"info": info}, true, "")
		return
	}

	// ClamAV is collected over the clamd TCP protocol (VERSION + STATS).
	if svc.ServiceType == "clamav" {
		version, verr := clamdCommand(c.clamavAddr, "VERSION")
		stats, serr := clamdCommand(c.clamavAddr, "STATS")
		if verr != nil && serr != nil {
			postObservation(map[string]any{}, false, "collection_failed")
			return
		}
		postObservation(map[string]any{"version": version, "stats": stats}, true, "")
		return
	}

	// Rspamd is collected over HTTP from the local controller (/metrics + /stat).
	if svc.ServiceType == "rspamd" {
		ctrlHeaders := map[string]string{}
		if c.rspamdPassword != "" {
			ctrlHeaders["Password"] = c.rspamdPassword
		}
		metricsText, merr := httpGetText(client, c.rspamdURL+"/metrics", ctrlHeaders)
		statJSON, serr := httpGetText(client, c.rspamdURL+"/stat", ctrlHeaders)
		if merr != nil && serr != nil {
			postObservation(map[string]any{}, false, "collection_failed")
			return
		}
		postObservation(map[string]any{"metrics": metricsText, "stat": statJSON}, true, "")
		return
	}

	// Robin is collected over HTTP from its local Prometheus metrics endpoint.
	if svc.ServiceType == "robin" {
		prom, err := httpGetText(client, c.robinMetricsURL+"/metrics/prometheus", nil)
		if err != nil {
			postObservation(map[string]any{}, false, "collection_failed")
			return
		}
		postObservation(map[string]any{"prometheus": prom}, true, "")
		return
	}

	// Postgres is collected by running one consolidated query via psql (no pg
	// client is bundled — the agent stays a thin executor) and shipping the JSON.
	if svc.ServiceType == "postgres" {
		if c.postgresDSN == "" {
			postObservation(map[string]any{}, false, "collector_unavailable")
			return
		}
		if _, err := exec.LookPath("psql"); err != nil {
			postObservation(map[string]any{}, false, "collector_unavailable")
			return
		}
		dsn, env := postgresDSNAndEnv(c.postgresDSN)
		out, err := captureProcessWithEnv(ctx, []string{"psql", dsn, "-tAqc", postgresSnapshotSQL}, false, env)
		if err != nil {
			log.Printf("robin-agent: postgres collect for %s failed: %v", svc.ServiceID, err)
			postObservation(map[string]any{}, false, "collection_failed")
			return
		}
		snap := strings.TrimSpace(string(out))
		if snap == "" {
			postObservation(map[string]any{}, false, "empty_metrics")
			return
		}
		postObservation(map[string]any{"snapshot": snap}, true, "")
		return
	}

	// MariaDB runs one statistics batch through its own client (see mariadb.go).
	if svc.ServiceType == "mariadb" {
		snapshot, errorCode := collectMariadb(ctx, c, svc.ServiceID, time.Now())
		if errorCode != "" {
			postObservation(map[string]any{}, false, errorCode)
			return
		}
		postObservation(map[string]any{"snapshot": snapshot}, true, "")
		return
	}

	samples, ok := metricsCollectors[svc.ServiceType]
	if !ok || len(samples) == 0 {
		postObservation(map[string]any{}, false, "collector_unavailable")
		return
	}
	if primary := c.execArgv(svc.ServiceID, samples[0].argv); len(primary) == 0 {
		postObservation(map[string]any{}, false, "collector_unavailable")
		return
	} else if _, err := exec.LookPath(primary[0]); err != nil {
		postObservation(map[string]any{}, false, "collector_unavailable")
		return
	}
	body := map[string]any{}
	for i, sample := range samples {
		full := c.execArgv(svc.ServiceID, sample.argv)
		if _, err := exec.LookPath(full[0]); err != nil {
			continue
		}
		out, err := captureProcess(ctx, full, sample.combined)
		if err != nil {
			if i == 0 || ctx.Err() != nil || errors.Is(err, errProcessOutputLimit) || errors.Is(err, exec.ErrWaitDelay) {
				log.Printf("robin-agent: metrics collect for %s failed: %v", svc.ServiceID, err)
				postObservation(map[string]any{}, false, "collection_failed")
				return
			}
			continue
		}
		body[sample.field] = string(out)
	}
	if len(body) == 0 {
		postObservation(map[string]any{}, false, "empty_metrics")
		return
	}
	postObservation(body, true, "")
}

// collectServices lists the services this agent is responsible for, reports
// what it can do for them, and ships their metrics and logs.
func collectServices(ctx context.Context, client *http.Client, c config, s state, actions *actionSet) ([]ownedService, bool) {
	var env apiEnvelope
	code, err := agentGet(ctx, client, c.adminURL+"/api/fleet/agent/services", s, &env)
	if err != nil || code < 200 || code >= 300 || !env.Success {
		return nil, false
	}
	var services []ownedService
	if err := json.Unmarshal(env.Data, &services); err != nil {
		return nil, false
	}
	actions.set(serviceReports(c, services, func(serviceID, tool string) bool { return tools.present(ctx, c, serviceID, tool) }))
	shipsLogs := map[string]bool{}
	for _, svc := range services {
		if svc.CollectLogs {
			shipsLogs[svc.ServiceID] = true
		}
	}
	if err := logStates.retain(c.statePath, shipsLogs); err != nil {
		log.Printf("robin-agent: warning: %v", err)
	}
	for _, svc := range services {
		if ctx.Err() != nil {
			return nil, false
		}
		if svc.CollectMetrics {
			pushServiceMetrics(ctx, client, c, s, svc)
		}
		if svc.CollectLogs {
			pushServiceLogs(ctx, client, c, s, svc)
		}
	}
	return services, true
}

// offerServices hands the applier the latest services, replacing a list it
// has not taken yet, so it never falls behind.
func offerServices(applies chan []ownedService, services []ownedService) {
	select {
	case <-applies:
	default:
	}
	applies <- services
}

// runCycles applies config on its own, with applyLoop, and runs heartbeat and
// collect every interval, offering the applier each list of services collect
// gets. Applying config can restart a service and wait for it for minutes, and
// collecting from many slow services takes as long: Admin takes an agent with
// no heartbeat for that long as offline, and refuses it commands. So neither
// holds up the heartbeat, and a collection still under way is not joined by
// another. When the agent stops, it returns once the collection has ended and
// the apply under way has stopped at its next step, or put back what it changed.
func runCycles(ctx context.Context, interval time.Duration, applies chan []ownedService, applyLoop func(), heartbeat func(), collect func() ([]ownedService, bool)) {
	applied := make(chan struct{})
	go func() {
		defer close(applied)
		applyLoop()
	}()
	collected := make(chan struct{}, 1)
	startCollecting := func() {
		go func() {
			if services, listed := collect(); listed {
				offerServices(applies, services)
			}
			collected <- struct{}{}
		}()
	}
	startCollecting()
	collecting, first := true, true
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			if collecting {
				<-collected
			}
			<-applied
			return
		case <-collected:
			collecting = false
			if first {
				// Report right away what this agent can do, rather than a cycle later.
				first = false
				heartbeat()
			}
		case <-ticker.C:
			heartbeat()
			if !collecting && ctx.Err() == nil {
				collecting = true
				startCollecting()
			}
		}
	}
}

// applyConfigLoop applies config for each list of services it is handed,
// until the agent stops.
func applyConfigLoop(ctx context.Context, client *http.Client, c config, s *state, applies <-chan []ownedService) {
	for {
		select {
		case <-ctx.Done():
			return
		case services := <-applies:
			syncConfig(ctx, client, c, s, services)
		}
	}
}

// syncConfig pulls each owned service's manifest and applies any change.
func syncConfig(ctx context.Context, client *http.Client, c config, s *state, services []ownedService) {
	if s.LastApplied == nil {
		s.LastApplied = map[string]string{}
	}
	for _, svc := range services {
		if ctx.Err() != nil {
			return
		}
		if !svc.CollectConfig {
			continue // logs-only responsibility (metrics/config stay direct)
		}
		started := time.Now()
		result := applyService(ctx, client, c, *s, svc)
		if result.status == "" {
			// Config unchanged. Robin Admin may have missed that it was applied,
			// or heard of a failure since, of a config now withdrawn.
			if report := s.SuccessReports[svc.ServiceID]; report.Due && report.Body["manifestSha256"] == result.manifestSha &&
				postStatus(client, c, *s, svc.ServiceID, report.Body) {
				s.SuccessReports[svc.ServiceID] = successReport{Body: report.Body}
				if err := saveState(c.statePath, *s); err != nil {
					log.Printf("robin-agent: warning: could not persist state: %v", err)
				}
			}
			continue
		}
		if result.restartFailed {
			if s.RestartBackoff == nil {
				s.RestartBackoff = map[string]restartBackoff{}
			}
			wait := restartRetryMin
			if b := s.RestartBackoff[svc.ServiceID]; b.Sha == result.manifestSha && b.Wait > 0 {
				wait = min(2*b.Wait, restartRetryMax)
			}
			s.RestartBackoff[svc.ServiceID] = restartBackoff{Sha: result.manifestSha, Wait: wait, Until: time.Now().Add(wait)}
			result.message += fmt.Sprintf("; tried again in %s unless the config changes", wait)
			if err := saveState(c.statePath, *s); err != nil {
				log.Printf("robin-agent: warning: could not persist state: %v", err)
			}
		}
		missed := len(s.MissedPostconf[svc.ServiceID]) > 0 || len(result.missed) > 0
		if s.MissedPostconf == nil {
			s.MissedPostconf = map[string][]unrestoredPostconf{}
		}
		if len(result.missed) > 0 {
			s.MissedPostconf[svc.ServiceID] = result.missed
		} else {
			delete(s.MissedPostconf, svc.ServiceID)
		}
		body := statusReport(result, started, time.Now())
		settled := postStatus(client, c, *s, svc.ServiceID, body)
		if result.status == "succeeded" {
			if s.SuccessReports == nil {
				s.SuccessReports = map[string]successReport{}
			}
			s.SuccessReports[svc.ServiceID] = successReport{Body: body, Due: !settled}
			delete(s.RestartBackoff, svc.ServiceID)
			delete(s.Unrestored, svc.ServiceID)
			s.LastApplied[svc.ServiceID] = result.manifestSha
			if s.AppliedFiles == nil {
				s.AppliedFiles = map[string][]string{}
			}
			s.AppliedFiles[svc.ServiceID] = result.applied
			if s.AppliedContainers == nil {
				s.AppliedContainers = map[string]map[string]string{}
			}
			s.AppliedContainers[svc.ServiceID] = result.containers
			if s.FilesIn == nil {
				s.FilesIn = map[string]map[string]string{}
			}
			s.FilesIn[svc.ServiceID] = result.filesIn
			if err := saveState(c.statePath, *s); err != nil {
				log.Printf("robin-agent: warning: could not persist state: %v", err)
			}
			log.Printf("robin-agent: applied config for %s (%s): %s", svc.ServiceID, svc.ServiceType, result.message)
		} else {
			if result.unrestored != nil {
				// The service may not hold the config applied before any more, so
				// that is applied again, and reported then, when it is wanted.
				if s.Unrestored == nil {
					s.Unrestored = map[string]*unrestored{}
				}
				s.Unrestored[svc.ServiceID] = result.unrestored
				delete(s.LastApplied, svc.ServiceID)
				delete(s.SuccessReports, svc.ServiceID)
			}
			// The config applied before may still be the current one: this failure
			// is not about it when it names none, or another.
			report, ok := s.SuccessReports[svc.ServiceID]
			due := report.Body["manifestSha256"] != result.manifestSha
			changed := ok && report.Due != due
			if changed {
				s.SuccessReports[svc.ServiceID] = successReport{Body: report.Body, Due: due}
			}
			if changed || missed || result.unrestored != nil || result.begun {
				if err := saveState(c.statePath, *s); err != nil {
					log.Printf("robin-agent: warning: could not persist state: %v", err)
				}
			}
			log.Printf("robin-agent: config apply failed for %s: %s", svc.ServiceID, result.message)
		}
	}
}

// aliveLimit is how old the last heartbeat attempt may be before the
// container health check fails: several cycles.
const aliveLimit = 3 * time.Minute

func alivePath(statePath string) string { return statePath + ".alive" }

// recordAlive marks that the agent is still sending heartbeats, whether or
// not Robin Admin answers: a restart would not bring Robin Admin back.
func recordAlive(c config) {
	if err := writeFileAtomic(alivePath(c.statePath), nil); err != nil {
		log.Printf("robin-agent: warning: %v", err)
	}
}

func checkAlive(statePath string, now time.Time) error {
	info, err := os.Stat(alivePath(statePath))
	if err != nil {
		return err
	}
	if age := now.Sub(info.ModTime()); age > aliveLimit {
		return fmt.Errorf("no heartbeat attempt for %s", age.Round(time.Second))
	}
	return nil
}

// subcommand is what the arguments ask for: "" is to run the agent. Arguments
// it does not know are an error, so a command meant for another version of the
// agent, such as a health check, does not start a second agent.
func subcommand(args []string) (string, error) {
	if len(args) >= 2 && args[0] == "logs" && args[1] == "preview" {
		return "logs preview", nil
	}
	if len(args) == 1 && args[0] == "health" {
		return "health", nil
	}
	for _, a := range args {
		if a == "-version" || a == "--version" || a == "-v" {
			return "version", nil
		}
	}
	if len(args) > 0 {
		return "", fmt.Errorf("unknown command %q: the agent takes no arguments, or health, logs preview or --version", strings.Join(args, " "))
	}
	return "", nil
}

func main() {
	command, err := subcommand(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "robin-agent:", err)
		os.Exit(2)
	}
	switch command {
	case "logs preview":
		if err := runLogPreview(os.Args[3:]); err != nil {
			fmt.Fprintln(os.Stderr, "robin-agent:", err)
			os.Exit(1)
		}
		return
	case "health":
		if err := checkAlive(statePathFromEnv(), time.Now()); err != nil {
			fmt.Fprintln(os.Stderr, "robin-agent:", err)
			os.Exit(1)
		}
		return
	case "version":
		fmt.Println("robin-agent", agentVersion)
		return
	}

	log.SetFlags(log.LstdFlags | log.LUTC)
	c, err := loadConfig()
	if err != nil {
		log.Fatalf("robin-agent: %v", err)
	}
	if sendsInClear(c.adminURL) {
		log.Printf("robin-agent: warning: %s is plain HTTP: this agent's credential and the config it is given, with its passwords and keys, can be read on the network", c.adminURL)
	}
	client := newHTTPClient(c.adminURL, c.insecureTLS)

	s, ok := loadState(c.statePath)
	if !ok && c.agentID != "" && c.credential != "" {
		// Pre-provisioned credential (ROBIN_AGENT_CREDENTIAL) — skip enrollment.
		s = state{AgentID: c.agentID, Credential: c.credential}
		if err := saveState(c.statePath, s); err != nil {
			log.Printf("robin-agent: warning: could not persist state to %s: %v", c.statePath, err)
		}
		log.Printf("robin-agent %s: using provisioned credential for agent %s", agentVersion, s.AgentID)
	} else if !ok {
		log.Printf("robin-agent %s: no stored credential; enrolling with %s", agentVersion, c.adminURL)
		s, err = enroll(client, c)
		if err != nil {
			log.Fatalf("robin-agent: %v", err)
		}
		if err := saveState(c.statePath, s); err != nil {
			log.Printf("robin-agent: warning: could not persist state to %s: %v", c.statePath, err)
		}
		log.Printf("robin-agent: enrolled as agent %s", s.AgentID)
	} else {
		if c.agentID != "" && c.agentID != s.AgentID && (c.credential != "" || c.enrollmentToken != "") {
			log.Printf("robin-agent: configured as agent %s, not %s as before", c.agentID, s.AgentID)
		}
		log.Printf("robin-agent %s: resuming as agent %s", agentVersion, s.AgentID)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	const interval = 30 * time.Second
	gate := newSSHGate(loadSSHGateConfig(os.Getenv))
	gate.start(ctx)
	finder := &identityFinder{client: client, c: c}
	for {
		next, found := runAgent(ctx, client, c, &s, gate, interval, finder)
		if !found {
			break
		}
		s = s.goOnAs(next)
		if err := saveState(c.statePath, s); err != nil {
			log.Printf("robin-agent: warning: could not persist state to %s: %v", c.statePath, err)
		} else {
			_ = os.Remove(enrolledPath(c.statePath))
		}
		log.Printf("robin-agent: going on as agent %s with a new credential", s.AgentID)
	}
	log.Printf("robin-agent: shutting down")
}

// runAgent runs the agent as s until it stops, or until finder has another
// identity for it to go on as; it then returns that, once everything that used
// the current one has stopped.
func runAgent(parent context.Context, client *http.Client, c config, s *state, gate *sshGate, interval time.Duration, finder *identityFinder) (state, bool) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	actions := &actionSet{}
	fetchAccess := fetchSSHAccess(client, c, *s)
	reply, err := heartbeat(client, c, *s, nil, gate)
	recordAlive(c)
	if next, found := finder.find(*s, gate, errors.Is(err, errCredentialRejected)); found {
		gate.sync(ctx, fetchAccess, reply.SSHAccessEtag, err)
		return next, parent.Err() == nil
	}
	if err != nil {
		log.Printf("robin-agent: initial heartbeat: %v", err)
	} else {
		log.Printf("robin-agent: online (heartbeat + config sync every %s, commands via long-poll)", interval)
	}
	gate.sync(ctx, fetchAccess, reply.SSHAccessEtag, err)
	// Config is applied on its own (see runCycles). The applier owns the
	// state; everything else needs only who the agent is.
	id := state{AgentID: s.AgentID, Credential: s.Credential}
	applies := make(chan []ownedService, 1)
	var running sync.WaitGroup
	probeRuntime := newProbeRuntime(client, c, id, reply.ProbeEnabled)
	running.Go(func() { probeRuntime.run(ctx) })
	if security := loadSecurityConfig(); security.enabled {
		running.Go(func() { runHostSecurity(ctx, client, c, id, security) })
	}

	var next state
	found, polling := false, false
	runCycles(ctx, interval, applies, func() { applyConfigLoop(ctx, client, c, s, applies) }, func() {
		reply, err := heartbeat(client, c, id, actions.serviceReports(), gate)
		recordAlive(c)
		if err != nil {
			log.Printf("robin-agent: heartbeat: %v", err)
		} else {
			probeRuntime.SetEnabled(reply.ProbeEnabled)
		}
		gate.sync(ctx, fetchAccess, reply.SSHAccessEtag, err)
		if !found && ctx.Err() == nil {
			if next, found = finder.find(id, gate, errors.Is(err, errCredentialRejected)); found {
				cancel()
			}
		}
	}, func() ([]ownedService, bool) {
		services, listed := collectServices(ctx, client, c, id, actions)
		if !polling {
			// Polls name the actions the first collection found.
			polling = true
			running.Go(func() { pollCommands(ctx, c, id, actions) })
		}
		return services, listed
	})
	if !found || parent.Err() != nil {
		return state{}, false
	}
	running.Wait()
	return next, true
}
