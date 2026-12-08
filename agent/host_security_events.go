package main

import (
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type securityEvent struct {
	ID             string    `json:"id"`
	ObservedAt     time.Time `json:"observedAt"`
	Type           string    `json:"type"`
	User           string    `json:"user,omitempty"`
	SourceIP       string    `json:"sourceIp,omitempty"`
	AuthMethod     string    `json:"authMethod,omitempty"`
	KeyFingerprint string    `json:"keyFingerprint,omitempty"`
	Process        string    `json:"process"`
	Line           string    `json:"line"`
}

type securityCounter struct {
	Minute                time.Time `json:"minute"`
	InvalidUser           int       `json:"invalidUser"`
	FailedKey             int       `json:"failedKey"`
	FailedPassword        int       `json:"failedPassword"`
	Successful            int       `json:"successful"`
	DistinctFailedSources int       `json:"distinctFailedSources"`
}

type securityCounterWindow struct {
	Counter securityCounter `json:"counter"`
	Sources map[string]bool `json:"sources"`
}

type securityEventBatch struct {
	Version  int               `json:"version"`
	BatchID  string            `json:"batchId"`
	Events   []securityEvent   `json:"events"`
	Counters []securityCounter `json:"counters"`
}

type securityLogState struct {
	AgentID          string                            `json:"agentId"`
	Cursor           *logCursor                        `json:"cursor,omitempty"`
	MailCursor       *logCursor                        `json:"mailCursor,omitempty"`
	RobinCursor      *logCursor                        `json:"robinCursor,omitempty"`
	Pending          *securityEventBatch               `json:"pending,omitempty"`
	PendingQueue     []*securityEventBatch             `json:"pendingQueue,omitempty"`
	Windows          map[string]*securityCounterWindow `json:"windows"`
	LastClosedMinute time.Time                         `json:"lastClosedMinute,omitzero"`
	InvalidUsers     map[string]time.Time              `json:"invalidUsers,omitempty"`
}

var securityLogMasks = []logMaskRule{
	{pattern: authorizationPattern, replacement: "${1}[REDACTED]"},
	{pattern: credentialJSONPattern, replacement: "${1}\"[REDACTED]\""},
	{pattern: credentialPattern, replacement: "$1$2[REDACTED]"},
	{pattern: bearerPattern, replacement: "${1}[REDACTED]"},
	{pattern: authPlainPattern, replacement: "${1}[REDACTED]${2}"},
}
var securityKeyMaterial = regexp.MustCompile(`(?i)(ssh-(?:rsa|ed25519|dss)|ecdsa-[a-z0-9@.-]+|sk-[a-z0-9@.-]+)\s+[A-Za-z0-9+/]{24,}={0,2}`)
var sshAccepted = regexp.MustCompile(`(?i)\bAccepted (\S+) for (\S+) from (\S+) port \d+`)
var sshFingerprint = regexp.MustCompile(`\bSHA256:[A-Za-z0-9+/]{43}\b`)
var sshFailed = regexp.MustCompile(`(?i)\b(?:Failed (password|publickey) for (invalid user )?\S+|Invalid user \S+) from (\S+)`)
var sshProcess = regexp.MustCompile(`\bsshd(?:-session)?\[(\d+)\]:`)
var dovecotLogin = regexp.MustCompile(`(?i)\b(imap|pop3|submission)-login:\s+Login:\s+user=<([^>\r\n]{1,256})>.*?\bmethod=([^,\s]{1,64}).*?\brip=([^,\s]{1,64})`)
var postfixSubmission = regexp.MustCompile(`(?i)\bpostfix/(submission|smtps)/smtpd(?:\[\d+\])?:`)
var postfixSaslUser = regexp.MustCompile(`\bsasl_username=([^,\s]{1,256})`)
var postfixSaslMethod = regexp.MustCompile(`\bsasl_method=([^,\s]{1,64})`)
var postfixClientIP = regexp.MustCompile(`\bclient=[^\r\n]*?\[([^\]\r\n]+)\]`)
var cyrusProcess = regexp.MustCompile(`(?:^|\s)(?:cyrus/)?(imap|imaps|imapd|pop3|pop3s|pop3d)(?:\[\d+\])?:\s+`)
var cyrusLogin = regexp.MustCompile(`^login:\s+.*?\[([^\]\r\n]+)\]\s+(\S+)\s+(\S+)`)
var robinProxyLogin = regexp.MustCompile(`\bProxy auth OK for \S+ as (\S+) \((imap|pop3)\) from (\S+)(?:\s+PRIORITY=[0-7])?\s*$`)
var mailboxLogField = regexp.MustCompile(`(?:^|[\s|])(event|protocol|remote_ip|username|username_truncated|auth_method|observed_at|r\.clienthost|u\.username|login\.mech|login\.anonymous)=("(?:[^"\\\r\n]|\\.)*"|[^"\s\\|]+)`)
var accountChanged = regexp.MustCompile(`\b(?:name|user)=['"]?([^,'";\s]+)`)
var sudoActor = regexp.MustCompile(`sudo(?:\[\d+\])?:\s*(\S+)\s*:`)
var auditRule = regexp.MustCompile(`\bkey=(?:"([^"]+)"|([^\s]+))`)
var fail2banIP = regexp.MustCompile(`\b(Unban|Ban)\s+(\S+)`)

func classifySecurityLine(line string, keys map[string]bool) (securityEvent, string, string) {
	e := securityEvent{}
	lower := strings.ToLower(line)
	if event, ok := classifyMailboxLine(line); ok {
		return event, "", ""
	}
	if match := dovecotLogin.FindStringSubmatch(line); match != nil {
		if event, ok := mailboxEvent(match[2], match[4], match[3], "dovecot-"+strings.ToLower(match[1])+"-login"); ok {
			return event, "", ""
		}
	}
	if postfixSubmission.MatchString(line) {
		user := postfixSaslUser.FindStringSubmatch(line)
		client := postfixClientIP.FindStringSubmatch(line)
		if user != nil && client != nil {
			authMethod := "unknown"
			if method := postfixSaslMethod.FindStringSubmatch(line); method != nil {
				authMethod = method[1]
			}
			submission := postfixSubmission.FindStringSubmatch(line)
			if event, ok := mailboxEvent(user[1], client[1], authMethod, "postfix-"+strings.ToLower(submission[1])); ok {
				return event, "", ""
			}
		}
	}
	if strings.Contains(lower, "sshd") {
		if match := sshFailed.FindStringSubmatch(line); match != nil {
			kind := "invalid_user"
			if match[2] == "" {
				switch strings.ToLower(match[1]) {
				case "password":
					kind = "failed_password"
				case "publickey":
					kind = "failed_key"
				}
			}
			return e, kind, match[3]
		}
		if match := sshAccepted.FindStringSubmatch(line); match != nil && net.ParseIP(match[3]) != nil {
			e.Type = "login"
			e.User = securityText(match[2])
			e.SourceIP = match[3]
			e.AuthMethod = securityText(strings.ToLower(match[1]))
			e.KeyFingerprint = sshFingerprint.FindString(line)
			e.Process = "sshd"
		} else if strings.Contains(lower, "sighup") || strings.Contains(lower, "reloading") || strings.Contains(lower, "reloaded") {
			e.Type = "sshd_reload"
			e.Process = "sshd"
		}
	}
	if e.Type == "" && strings.Contains(lower, "sudo") {
		if match := sudoActor.FindStringSubmatch(line); match != nil {
			e.Type = "sudo"
			e.User = securityText(match[1])
			e.Process = "sudo"
		}
	}
	if e.Type == "" && (strings.Contains(lower, " su[") || strings.Contains(lower, " su:")) {
		e.Type = "su"
		e.Process = "su"
	}
	if e.Type == "" {
		for _, candidate := range []struct{ process, kind string }{
			{"useradd", "user_change"}, {"usermod", "user_change"}, {"userdel", "user_change"},
			{"groupadd", "group_change"}, {"groupmod", "group_change"}, {"groupdel", "group_change"},
			{"passwd", "password_change"}, {"chpasswd", "password_change"},
		} {
			if strings.Contains(lower, " "+candidate.process+"[") || strings.Contains(lower, " "+candidate.process+":") {
				e.Type = candidate.kind
				e.Process = candidate.process
				if match := accountChanged.FindStringSubmatch(line); match != nil {
					e.User = securityText(match[1])
				}
				break
			}
		}
	}
	if e.Type == "" && strings.Contains(lower, "fail2ban") {
		if match := fail2banIP.FindStringSubmatch(line); match != nil && net.ParseIP(match[2]) != nil {
			e.Type = "fail2ban_" + strings.ToLower(match[1])
			e.SourceIP = match[2]
			e.Process = "fail2ban"
		}
	}
	if e.Type == "" && len(keys) > 0 {
		if match := auditRule.FindStringSubmatch(line); match != nil && (keys[match[1]] || keys[match[2]]) {
			e.Type = "auditd"
			e.Process = "auditd"
		}
	}
	switch e.Type {
	case "login", "sshd_reload", "fail2ban_ban", "fail2ban_unban":
		e.Line = securityText(line)
	case "sudo":
		prefix, _, _ := strings.Cut(line, "COMMAND=")
		e.Line = securityText(prefix + " [command details redacted]")
	case "su", "user_change", "group_change", "password_change", "auditd":
		e.Line = e.Process + " [" + e.Type + " details redacted]"
	}
	return e, "", ""
}

func mailboxEvent(user, ip, method, process string) (securityEvent, bool) {
	address, err := netip.ParseAddr(ip)
	if err != nil || user == "" || user == "~null~" {
		return securityEvent{}, false
	}
	sourceIP := address.WithZone("").Unmap().String()
	if method == "" || method == "~null~" {
		method = "unknown"
	}
	username := securityText(user)
	if len(user) > 512 {
		username = ""
	}
	return securityEvent{
		Type: "mailbox_login", User: username, SourceIP: sourceIP,
		AuthMethod: securityText(strings.ToLower(method)), Process: process,
		Line: "Successful mailbox authentication (details redacted)",
	}, true
}

func mailboxFields(line string) (map[string]string, bool) {
	fields := make(map[string]string)
	for _, match := range mailboxLogField.FindAllStringSubmatch(line, -1) {
		key, value := match[1], match[2]
		if _, exists := fields[key]; exists || len(value) > 2048 {
			return nil, false
		}
		if strings.HasPrefix(value, `"`) {
			var err error
			value, err = unquoteMailboxField(value)
			if err != nil {
				return nil, false
			}
		}
		fields[key] = value
	}
	return fields, true
}

func unquoteMailboxField(value string) (string, error) {
	var decoded string
	if err := json.Unmarshal([]byte(value), &decoded); err == nil {
		return decoded, nil
	}
	var quoted strings.Builder
	for i := 0; i < len(value); i++ {
		quoted.WriteByte(value[i])
		if value[i] != '\\' || i+1 >= len(value) {
			continue
		}
		i++
		if value[i] == 'x' && i+4 < len(value) && value[i+1] == '{' && value[i+4] == '}' {
			quoted.WriteByte('x')
			quoted.WriteString(value[i+2 : i+4])
			i += 4
		} else {
			quoted.WriteByte(value[i])
		}
	}
	return strconv.Unquote(quoted.String())
}

func classifyMailboxLine(line string) (securityEvent, bool) {
	if match := cyrusProcess.FindStringSubmatchIndex(line); match != nil {
		process := "cyrus-" + line[match[2]:match[3]]
		message := line[match[1]:]
		if fields, ok := mailboxFields(message); ok && fields["event"] == "login.good" && fields["login.anonymous"] != "1" && !strings.EqualFold(fields["u.username"], "anonymous") {
			ip := fields["r.clienthost"]
			if start := strings.LastIndex(ip, "["); start >= 0 && strings.HasSuffix(ip, "]") {
				ip = ip[start+1 : len(ip)-1]
			}
			return mailboxEvent(fields["u.username"], ip, fields["login.mech"], process)
		}
		if match := cyrusLogin.FindStringSubmatch(message); match != nil {
			if strings.EqualFold(match[2], "anonymous") {
				return securityEvent{}, false
			}
			return mailboxEvent(match[2], match[1], match[3], process)
		}
	}
	if strings.Contains(line, "MailProxyAuthHandler") {
		if match := robinProxyLogin.FindStringSubmatch(line); match != nil {
			return mailboxEvent(match[1], match[3], "unknown", "robin-proxy-"+match[2])
		}
	}
	if strings.Contains(line, "robin.audit") {
		fields, ok := mailboxFields(line)
		if !ok || fields["event"] != "authentication_success" || fields["protocol"] != "smtp" {
			return securityEvent{}, false
		}
		observed, err := time.Parse(time.RFC3339Nano, fields["observed_at"])
		if err != nil {
			return securityEvent{}, false
		}
		event, ok := mailboxEvent(fields["username"], fields["remote_ip"], fields["auth_method"], "robin-smtp")
		if fields["username_truncated"] == "true" || len(fields["username"]) > 512 {
			event.User = ""
		}
		event.ObservedAt = observed.UTC()
		return event, ok
	}
	return securityEvent{}, false
}

const hostSecurityJournalFilter = `Accepted|Failed (password|publickey)|Invalid user|sudo|su\[|useradd|usermod|userdel|groupadd|groupmod|groupdel|passwd|fail2ban|SIGHUP|Reload|type=SYSCALL|imap-login|pop3-login|submission-login|sasl_username|login:|event=login.good`
const hostSecurityReadLines = 500
const hostSecurityReadBytes = 256 << 10

func readHostSecurityLog(ctx context.Context, cursor *logCursor) (*logBatch, bool, error) {
	// Use one auth stream so journald and traditional syslog cannot double count.
	journalAvailable := hostSecurityJournalAvailable()
	if journalAvailable && (cursor == nil || cursor.Key == "host-journal") {
		batch, more, err := followJournalWithLimits(ctx, "host-journal", "", hostSecurityJournalFilter, cursor, 100, 32<<10, hostSecurityReadLines, hostSecurityReadBytes)
		if err == nil && (cursor != nil || batch.Next.Journal != "") {
			return batch, more, nil
		}
	}
	for _, path := range []string{"/var/log/auth.log", "/var/log/secure", "/var/log/mail.log"} {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			if cursor != nil && cursor.Key != path {
				cursor = nil
			}
			batch, more, err := followFileWithTail(path, path, "", cursor, hostSecurityReadBytes, hostSecurityReadLines, 100, 32<<10)
			if err == nil {
				return batch, more, nil
			}
		}
	}
	if cursor != nil && cursor.Key != "host-journal" {
		cursor = nil
	}
	if !journalAvailable {
		return nil, false, nil
	}
	return followJournalWithLimits(ctx, "host-journal", "", hostSecurityJournalFilter, cursor, 100, 32<<10, hostSecurityReadLines, hostSecurityReadBytes)
}

func hostSecurityJournalAvailable() bool {
	_, err := exec.LookPath("journalctl")
	return err == nil
}

func readHostSecurityMailLog(cursor *logCursor) (*logBatch, bool, error) {
	const path = "/var/log/mail.log"
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return followFileWithTail("host-mail:"+path, path, "", cursor, hostSecurityReadBytes, hostSecurityReadLines, 100, 32<<10)
}

func readHostSecurityRobinLog(ctx context.Context, cursor *logCursor) (*logBatch, bool, error) {
	return collectLogsWithLimits(ctx, ownedService{ServiceType: "robin"}, cursor, 100, 32<<10, hostSecurityReadLines, hostSecurityReadBytes, nil)
}

func saveHostSecurityLog(path string, data *securityLogState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	stored := *data
	var err error
	stored.RobinCursor, err = transformHostSecurityRobinCursor(path, data, true)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(&stored)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".host-security-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(raw); err != nil {
		file.Close()
		return err
	}
	if err = file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func transformHostSecurityRobinCursor(path string, data *securityLogState, encrypt bool) (*logCursor, error) {
	var aead cipher.AEAD
	if logCursorNeedsCipher(data.RobinCursor) {
		store := logStateStore{path: path}
		var err error
		aead, err = store.logStateCipher(encrypt)
		if err != nil {
			return nil, err
		}
	}
	return transformLogCursor(data.RobinCursor, data.AgentID+":host-security:robin", aead, encrypt)
}

func securityRecordCounter(windows map[string]*securityCounterWindow, t time.Time, kind, ip string) {
	minute := t.UTC().Truncate(time.Minute)
	key := minute.Format(time.RFC3339)
	bucket := windows[key]
	if bucket == nil {
		bucket = &securityCounterWindow{Counter: securityCounter{Minute: minute}, Sources: map[string]bool{}}
		windows[key] = bucket
	}
	switch kind {
	case "invalid_user":
		bucket.Counter.InvalidUser++
	case "failed_key":
		bucket.Counter.FailedKey++
	case "failed_password":
		bucket.Counter.FailedPassword++
	case "login":
		bucket.Counter.Successful++
	}
	// Keep addresses out of telemetry and bound the temporary set during a flood.
	if parsed := net.ParseIP(ip); parsed != nil && len(bucket.Sources) < 4096 {
		bucket.Sources[securityHash([]byte(parsed.String()))] = true
		bucket.Counter.DistinctFailedSources = len(bucket.Sources)
	}
}

func recordFailedHostLogin(data *securityLogState, line, kind, ip string, observed time.Time) {
	if kind == "invalid_user" {
		if match := sshProcess.FindStringSubmatch(line); match != nil {
			if data.InvalidUsers == nil {
				data.InvalidUsers = map[string]time.Time{}
			}
			key := match[1] + "|" + ip
			if strings.Contains(strings.ToLower(line), "failed ") {
				previous, seen := data.InvalidUsers[key]
				delete(data.InvalidUsers, key)
				if seen && !observed.Before(previous) && observed.Sub(previous) <= time.Minute {
					return
				}
			} else if len(data.InvalidUsers) < 4096 {
				data.InvalidUsers[key] = observed
			}
		}
	}
	securityRecordCounter(data.Windows, observed, kind, ip)
}

func securityPost(ctx context.Context, client *http.Client, c config, s state, endpoint string, body any) (int, error) {
	return postJSONContext(ctx, client, c.adminURL+"/api/fleet/agent/host-security/"+endpoint, map[string]string{
		"Authorization": "Bearer " + s.Credential, "X-Robin-Agent-Id": s.AgentID,
	}, body, nil)
}

func shipHostSecurityEvents(ctx context.Context, client *http.Client, c config, s state, cfg securityConfig, path string, data *securityLogState) error {
	if data.Pending == nil && len(data.PendingQueue) > 0 {
		data.Pending, data.PendingQueue = data.PendingQueue[0], data.PendingQueue[1:]
	}
	if data.Pending == nil {
		input, more, err := readHostSecurityLog(ctx, data.Cursor)
		if err != nil {
			return err
		}
		var mailInput *logBatch
		mailMore := false
		if input != nil && input.Next.Key != "host-journal" && input.Next.Key != "/var/log/mail.log" {
			mailInput, mailMore, err = readHostSecurityMailLog(data.MailCursor)
			if err != nil {
				return err
			}
		}
		robinInput, _, robinErr := readHostSecurityRobinLog(ctx, data.RobinCursor)
		if robinErr != nil {
			log.Printf("robin-agent: Robin authentication log collection failed: %v", robinErr)
			robinInput = nil
		}
		now := time.Now().UTC()
		for key, observed := range data.InvalidUsers {
			if now.Sub(observed) > time.Minute {
				delete(data.InvalidUsers, key)
			}
		}
		if input == nil {
			if data.Cursor == nil && robinInput == nil {
				return nil
			}
			if data.Cursor != nil {
				input = &logBatch{Next: *data.Cursor}
			} else {
				input = &logBatch{Next: logCursor{Key: "host-journal"}}
			}
		}
		events := []securityEvent{}
		// On first enrollment or source reset take the position without alerting on old events.
		type sourceLine struct {
			line  string
			at    time.Time
			id    string
			robin bool
		}
		var lines []sourceLine
		appendLines := func(batch *logBatch, robin bool) {
			if batch == nil || batch.Reset {
				return
			}
			position, _ := json.Marshal(batch.Next)
			for i, line := range batch.Lines {
				if i < len(batch.Historical) && batch.Historical[i] {
					continue
				}
				observed := now
				if i < len(batch.Times) {
					if t, err := time.Parse(time.RFC3339Nano, batch.Times[i]); err == nil && t.Before(now.Add(5*time.Minute)) {
						observed = t.UTC()
					}
				}
				id := securityHash(append(append([]byte(nil), position...), []byte("|"+strconv.Itoa(i))...))
				lines = append(lines, sourceLine{line: line, at: observed, id: id, robin: robin})
			}
		}
		appendLines(input, false)
		appendLines(mailInput, false)
		appendLines(robinInput, true)
		sort.SliceStable(lines, func(i, j int) bool { return lines[i].at.Before(lines[j].at) })
		for _, record := range lines {
			line, observed := record.line, record.at
			event, failed, ip := classifySecurityLine(line, cfg.auditKeys)
			isRobin := event.Type == "mailbox_login" && strings.HasPrefix(event.Process, "robin-")
			if record.robin != isRobin {
				continue
			}
			if failed != "" {
				recordFailedHostLogin(data, line, failed, ip, observed)
				continue
			}
			if event.Type == "" {
				continue
			}
			if event.ObservedAt.IsZero() {
				event.ObservedAt = observed
			} else if event.ObservedAt.After(now.Add(5 * time.Minute)) {
				continue
			}
			if event.Type == "login" {
				securityRecordCounter(data.Windows, observed, "login", "")
			}
			event.ID = record.id
			events = append(events, event)
		}
		counters := []securityCounter{}
		if input.Reset {
			data.LastClosedMinute = now.Truncate(time.Minute)
		} else if !more {
			last := now.Truncate(time.Minute).Add(-time.Minute)
			first := data.LastClosedMinute.Add(time.Minute)
			if data.LastClosedMinute.IsZero() || last.Sub(first) > time.Hour {
				first = last
			}
			for minute := first; !minute.After(last); minute = minute.Add(time.Minute) {
				securityRecordCounter(data.Windows, minute, "", "")
				data.LastClosedMinute = minute
			}
		}
		if !more || len(data.Windows) > 16 {
			for key, bucket := range data.Windows {
				if bucket.Counter.Minute.Before(now.Truncate(time.Minute)) {
					counters = append(counters, bucket.Counter)
					delete(data.Windows, key)
				}
			}
		}
		data.Cursor = &input.Next
		if mailInput != nil {
			data.MailCursor = &mailInput.Next
		} else if !mailMore && data.Cursor.Key == "host-journal" {
			data.MailCursor = nil
		}
		if robinInput != nil {
			data.RobinCursor = &robinInput.Next
		}
		if len(events) > 0 || len(counters) > 0 {
			batches := boundedHostSecurityBatches(&securityEventBatch{Version: 1, BatchID: securityHash([]byte(time.Now().UTC().Format(time.RFC3339Nano) + s.AgentID)), Events: events, Counters: counters})
			data.Pending, data.PendingQueue = batches[0], batches[1:]
		}
		if err := saveHostSecurityLog(path, data); err != nil {
			return err
		}
	}
	if data.Pending == nil {
		return nil
	}
	// Persist before transmission on every attempt, including a retry after a disk error.
	if err := saveHostSecurityLog(path, data); err != nil {
		return err
	}
	code, err := securityPost(ctx, client, c, s, "events", data.Pending)
	if err != nil {
		return err
	}
	switch {
	case code >= 200 && code < 300:
		data.Pending = nil
	case code == http.StatusBadRequest || code == http.StatusRequestEntityTooLarge || code == http.StatusUnprocessableEntity:
		left, right := splitHostSecurityBatch(data.Pending)
		data.Pending = left
		if right != nil {
			data.PendingQueue = append([]*securityEventBatch{right}, data.PendingQueue...)
		} else {
			log.Printf("robin-agent: discarded one permanently rejected security record (status %d)", code)
		}
	default:
		return errors.New("server did not acknowledge security events")
	}
	return saveHostSecurityLog(path, data)
}

func boundedHostSecurityBatches(batch *securityEventBatch) []*securityEventBatch {
	if len(batch.Events) <= 500 && len(batch.Counters) <= 1000 {
		return []*securityEventBatch{batch}
	}
	left, right := splitHostSecurityBatch(batch)
	return append(boundedHostSecurityBatches(left), boundedHostSecurityBatches(right)...)
}

func splitHostSecurityBatch(batch *securityEventBatch) (*securityEventBatch, *securityEventBatch) {
	count := len(batch.Events) + len(batch.Counters)
	if count <= 1 {
		return nil, nil
	}
	left, right := *batch, *batch
	left.BatchID = securityHash([]byte(batch.BatchID + ":left"))
	right.BatchID = securityHash([]byte(batch.BatchID + ":right"))
	eventSplit := min(count/2, len(batch.Events))
	counterSplit := count/2 - eventSplit
	left.Events, right.Events = batch.Events[:eventSplit], batch.Events[eventSplit:]
	left.Counters, right.Counters = batch.Counters[:counterSplit], batch.Counters[counterSplit:]
	return &left, &right
}

func runHostSecurity(ctx context.Context, client *http.Client, c config, s state, cfg securityConfig) {
	snapshotDelay := time.NewTimer(time.Duration(rand.Int64N(int64(10 * time.Second))))
	defer snapshotDelay.Stop()
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	path := c.statePath + ".host-security.json"
	data := securityLogState{AgentID: s.AgentID, Windows: map[string]*securityCounterWindow{}}
	if raw, err := os.ReadFile(path); err == nil {
		var previous securityLogState
		if json.Unmarshal(raw, &previous) == nil && previous.AgentID == s.AgentID && previous.Windows != nil {
			previous.RobinCursor, err = transformHostSecurityRobinCursor(path, &previous, false)
			if err != nil {
				log.Printf("robin-agent: host security state unavailable: %v", err)
				return
			}
			data = previous
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		log.Printf("robin-agent: host security state unavailable: %v", err)
	}
	readEvents := func() {
		reading, cancel := context.WithTimeout(ctx, 8*time.Second)
		err := shipHostSecurityEvents(reading, client, c, s, cfg, path, &data)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Printf("robin-agent: host security events: %v", err)
		}
	}
	readEvents()
	lastHash := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-snapshotDelay.C:
			// Room for the 12 s APT simulation plus the integrity scan after it.
			collection, cancel := context.WithTimeout(ctx, 30*time.Second*securityTimeoutScale())
			sections := collectSecuritySnapshot(collection, cfg)
			cancel()
			raw, _ := json.Marshal(sections)
			hash := securityHash(raw)
			body := map[string]any{"version": 1, "hash": hash, "observedAt": time.Now().UTC(), "intervalSeconds": int(cfg.interval / time.Second)}
			if hash != lastHash {
				body["sections"] = sections
			}
			code, err := securityPost(ctx, client, c, s, "snapshot", body)
			if err == nil && code == http.StatusConflict && body["sections"] == nil {
				body["sections"] = sections
				code, err = securityPost(ctx, client, c, s, "snapshot", body)
			}
			if err == nil && code >= 200 && code < 300 {
				lastHash = hash
			} else {
				log.Printf("robin-agent: security snapshot rejected (status %d)", code)
			}
			jitter := time.Duration(rand.Int64N(int64(cfg.interval / 10)))
			snapshotDelay.Reset(cfg.interval + jitter)
		case <-ticker.C:
			readEvents()
		}
	}
}
