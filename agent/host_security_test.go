package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func fixtureSecurityKey() string {
	keyType := []byte("ssh-ed25519")
	blob := binary.BigEndian.AppendUint32(nil, uint32(len(keyType)))
	blob = append(blob, keyType...)
	blob = binary.BigEndian.AppendUint32(blob, 32)
	blob = append(blob, make([]byte, 32)...)
	return base64.StdEncoding.EncodeToString(blob)
}

func TestHostSecurityAuthorizedKey(t *testing.T) {
	material := fixtureSecurityKey()
	item, ok := parseSecurityKey(`from="192.0.2.1,192.0.2.2",command="sample, token=demo",restrict ssh-ed25519 `+material+" test comment", "test", "/home/test/.ssh/authorized_keys")
	if !ok {
		t.Fatal("key was not parsed")
	}
	value := item.Value.(map[string]any)
	if value["bits"] != 256 || value["comment"] != "test comment" || !strings.HasPrefix(value["fingerprint"].(string), "SHA256:") {
		t.Fatalf("unexpected key metadata: %v", value)
	}
	output := fmt.Sprint(value)
	if strings.Contains(output, material) || strings.Contains(output, "demo") || !strings.Contains(output, "from=192.0.2.1,192.0.2.2") {
		t.Fatalf("incorrect key redaction or options: %s", output)
	}
}

func TestHostSecuritySplitPreservesRecordsAndBatchIdentity(t *testing.T) {
	batch := &securityEventBatch{Version: 1, BatchID: strings.Repeat("a", 64),
		Events:   []securityEvent{{ID: "first"}, {ID: "second"}, {ID: "third"}},
		Counters: []securityCounter{{Successful: 2}},
	}
	left, right := splitHostSecurityBatch(batch)
	if left.BatchID == right.BatchID || left.BatchID == batch.BatchID || right.BatchID == batch.BatchID {
		t.Fatal("split batches must have independent receipt keys")
	}
	if len(left.Events) != 2 || left.Events[1].ID != "second" || len(right.Events) != 1 ||
		right.Events[0].ID != "third" || right.Counters[0].Successful != 2 {
		t.Fatalf("split changed record order or counters: %+v %+v", left, right)
	}
	single, rest := splitHostSecurityBatch(&securityEventBatch{Events: []securityEvent{{ID: "first"}}})
	if single != nil || rest != nil {
		t.Fatal("single record cannot be split further")
	}
}

func TestHostSecurityResumesSplitBatchAfterRestart(t *testing.T) {
	sent := make(chan securityEventBatch, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var batch securityEventBatch
		if err := json.NewDecoder(req.Body).Decode(&batch); err != nil {
			http.Error(w, "invalid test payload", http.StatusBadRequest)
			return
		}
		sent <- batch
		if len(batch.Events) > 1 {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	path := filepath.Join(t.TempDir(), "events.json")
	log := securityLogState{Pending: &securityEventBatch{
		Version: 1, BatchID: strings.Repeat("a", 64),
		Events: []securityEvent{{ID: "first"}, {ID: "second"}}, Counters: []securityCounter{},
	}}
	send := func() {
		t.Helper()
		if err := shipHostSecurityEvents(context.Background(), server.Client(), config{adminURL: server.URL},
			state{AgentID: "fixture"}, securityConfig{}, path, &log); err != nil {
			t.Fatal(err)
		}
	}
	send()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	log = securityLogState{}
	if err := json.Unmarshal(raw, &log); err != nil {
		t.Fatal(err)
	}
	send()
	send()
	if len(sent) != 3 || log.Pending != nil || len(log.PendingQueue) != 0 {
		t.Fatal("split records were not delivered after the retry")
	}
	<-sent
	first, second := <-sent, <-sent
	if len(first.Events) != 1 || first.Events[0].ID != "first" ||
		len(second.Events) != 1 || second.Events[0].ID != "second" {
		t.Fatal("split records were delivered out of order")
	}
}

func TestHostSecurityOmitsOversizedInventoryWithoutInventingRemovals(t *testing.T) {
	sections := map[string]securitySection{"integrity": securitySectionResult([]securityItem{
		{ID: "/short", Value: map[string]string{"path": "/short", "sha256": strings.Repeat("a", 64)}},
		{ID: "/long", Value: map[string]string{"path": "/" + strings.Repeat("a", 512), "sha256": strings.Repeat("b", 64)}},
	}, nil)}
	section := fitSecuritySnapshot(sections)["integrity"]
	if section.Complete || len(section.Items) != 1 || section.Items[0].ID != "/short" {
		t.Fatalf("unexpected bounded inventory: %+v", section)
	}
}

func TestHostSecurityForcedCommandCannotInjectOptions(t *testing.T) {
	options := securityKeyOptions(`command="fixture,restrict,from=ignored",from="192.0.2.0/24"`)
	if len(options) != 2 || options[0] != "command=[redacted]" || options[1] != "from=192.0.2.0/24" {
		t.Fatalf("unexpected options: %v", options)
	}
}

func TestHostSecurityCountsOneInvalidLoginPair(t *testing.T) {
	state := &securityLogState{Windows: map[string]*securityCounterWindow{}}
	at := time.Now().UTC().Truncate(time.Minute)
	recordFailedHostLogin(state, "sshd[1]: Invalid user fixture from 192.0.2.10", "invalid_user", "192.0.2.10", at)
	recordFailedHostLogin(state, "sshd[1]: Failed password for invalid user fixture from 192.0.2.10", "invalid_user", "192.0.2.10", at.Add(time.Second))
	recordFailedHostLogin(state, "sshd[1]: Failed password for invalid user fixture from 192.0.2.10", "invalid_user", "192.0.2.10", at.Add(2*time.Second))
	if count := state.Windows[at.Format(time.RFC3339)].Counter.InvalidUser; count != 2 {
		t.Fatalf("wanted two attempts, got %d", count)
	}
}

func TestHostSecurityEffectiveSSHSettings(t *testing.T) {
	items, paths := securitySSHD("port 22\nport 5222\npasswordauthentication no\npermitrootlogin prohibit-password\nauthorizedkeysfile .ssh/authorized_keys /etc/ssh/keys/%u\nsetenv OTHER=SECRET\n")
	if len(items) != 4 || len(paths) != 2 || strings.Contains(fmt.Sprint(items), "SECRET") {
		t.Fatalf("unexpected effective settings %v", items)
	}
}

func TestHostSecurityAuthLogFormats(t *testing.T) {
	cases := []struct{ line, kind, failed, user string }{
		{"Nov 19 10:33:01 debian sshd[42]: Accepted password for test from 192.0.2.10 port 5555 ssh2", "login", "", "test"},
		{"2026-11-19T10:34:00+0000 ubuntu sshd-session[4]: Accepted publickey for test from 2001:db8::2 port 123 ssh2: ED25519 SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "login", "", "test"},
		{"Nov 19 10:35:00 mail dovecot: imap-login: Login: user=<alice@example.test>, method=PLAIN, rip=192.0.2.30, lip=192.0.2.10, mpid=42, TLS", "mailbox_login", "", "alice@example.test"},
		{"Nov 19 10:36:00 mail dovecot: submission-login: Login: user=<alice>, method=LOGIN, rip=2001:db8::30, lip=2001:db8::10", "mailbox_login", "", "alice"},
		{"Nov 19 10:37:00 mail postfix/submission/smtpd[42]: 123: client=client.example[198.51.100.4], sasl_method=PLAIN, sasl_username=alice", "mailbox_login", "", "alice"},
		{"Nov 19 10:33:01 rhel sshd[42]: Failed password for invalid user demo from 192.0.2.20 port 123 ssh2", "", "invalid_user", ""},
		{"Nov 19 10:33:01 rhel sshd[42]: Failed publickey for test from 192.0.2.20 port 123 ssh2", "", "failed_key", ""},
		{"Nov 19 10:33:01 rhel sshd[42]: Invalid user demo from 192.0.2.20 port 123", "", "invalid_user", ""},
		{"Nov 19 10:38:00 mail postfix/smtpd[42]: 123: client=client.example[198.51.100.4], sasl_method=PLAIN, sasl_username=alice", "", "", ""},
		{"Nov 19 10:33:01 rhel sudo[2]: test : TTY=pts/1 ; USER=root ; COMMAND=/bin/example SECRET", "sudo", "", "test"},
		{"Nov 19 10:33:01 rhel useradd[2]: new user: name=test, UID=1001", "user_change", "", "test"},
	}
	for _, test := range cases {
		event, failed, _ := classifySecurityLine(test.line, nil)
		if event.Type != test.kind || failed != test.failed || event.User != test.user || strings.Contains(event.Line, "SECRET") {
			t.Fatalf("line %q produced %+v and %s", test.line, event, failed)
		}
		if test.kind == "mailbox_login" && (event.SourceIP == "" || event.Process == "" ||
			event.Line != "Successful mailbox authentication (details redacted)" || strings.Contains(event.Line, "alice")) {
			t.Fatalf("mailbox login leaked details or omitted source metadata: %+v", event)
		}
		if test.failed != "" && event.Line != "" {
			t.Fatal("failed authentication produced a log line")
		}
	}
}

func TestHostSecurityMailboxProviders(t *testing.T) {
	const robin = `INFO |1206-133627937|smtp|robin.audit|session|||event=authentication_success protocol=smtp remote_ip=192.0.2.30 username="alice@example.test" auth_method=PLAIN observed_at=2026-12-06T13:36:27.937Z session_uid=session`
	cases := []struct {
		name, line, user, ip, method, process string
	}{
		{"cyrus plaintext", `Dec 6 13:36:27 mail cyrus/imap[42]: login: client [192.0.2.30] alice plaintext+TLS User logged in`, "alice", "192.0.2.30", "plaintext+tls", "cyrus-imap"},
		{"cyrus sasl ipv6", `imap[42]: login: client [2001:db8::30] alice PLAIN+TLS User logged in SESSIONID=<session>`, "alice", "2001:db8::30", "plain+tls", "cyrus-imap"},
		{"cyrus scoped ipv6", `imap[42]: login: client [fe80::30%eth0] alice PLAIN User logged in`, "alice", "fe80::30", "plain", "cyrus-imap"},
		{"cyrus pop3", `cyrus/pop3[42]: login: client [::ffff:192.0.2.30] alice LOGIN User logged in`, "alice", "192.0.2.30", "login", "cyrus-pop3"},
		{"cyrus structured", `cyrus/imap[42]: event=login.good r.clienthost="client [192.0.2.30]" u.username="alice\x{20}smith" login.mech=PLAIN login.tls=1`, "alice smith", "192.0.2.30", "plain", "cyrus-imap"},
		{"cyrus escaped slash", `imap[42]: event=login.good r.clienthost="client [2001:db8::30]" u.username="alice\\x{20}" login.mech=LOGIN`, `alice\x{20}`, "2001:db8::30", "login", "cyrus-imap"},
		{"cyrus failed", `cyrus/imap[42]: badlogin: client [192.0.2.30] alice PLAIN authentication failed`, "", "", "", ""},
		{"cyrus structured failed", `imap[42]: event=login.bad r.clienthost="client [192.0.2.30]" u.username=alice login.mech=PLAIN`, "", "", "", ""},
		{"cyrus anonymous", `imap[42]: login: client [192.0.2.30] anonymous SECRET`, "", "", "", ""},
		{"cyrus structured anonymous", `imap[42]: event=login.good r.clienthost="client [192.0.2.30]" login.anonymous=1 login.password=SECRET`, "", "", "", ""},
		{"cyrus invalid ip", `imap[42]: login: client [not-an-ip] alice PLAIN User logged in`, "", "", "", ""},
		{"cyrus missing user", `imap[42]: event=login.good r.clienthost="client [192.0.2.30]" login.mech=PLAIN`, "", "", "", ""},
		{"unrelated login", `other[42]: login: client [192.0.2.30] alice PLAIN User logged in`, "", "", "", ""},
		{"robin smtp", robin, "alice@example.test", "192.0.2.30", "plain", "robin-smtp"},
		{"robin scoped ipv6", strings.Replace(robin, "192.0.2.30", "fe80::30%4", 1), "alice@example.test", "fe80::30", "plain", "robin-smtp"},
		{"robin unicode", strings.Replace(robin, `"alice@example.test"`, `"alice\u00e9@example.test"`, 1), "alice\u00e9@example.test", "192.0.2.30", "plain", "robin-smtp"},
		{"robin truncated identity", robin + " username_truncated=true", "", "192.0.2.30", "plain", "robin-smtp"},
		{"robin invalid timestamp", strings.Replace(robin, "2026-12-06T13:36:27.937Z", "invalid", 1), "", "", "", ""},
		{"robin duplicate ip", robin + " remote_ip=198.51.100.1", "", "", "", ""},
		{"robin invalid ip", strings.Replace(robin, "192.0.2.30", "invalid", 1), "", "", "", ""},
		{"robin connection summary", `INFO |1206-133627937|smtp|robin.audit|session|||event=connection_outcome remote_ip=192.0.2.30 authenticated=true`, "", "", "", ""},
		{"robin protocol response", `robin.smtp: 235 2.7.0 Authentication successful`, "", "", "", ""},
		{"robin proxy", `INFO |1206-133627937|proxy|endpoints.MailProxyAuthHandler||||Proxy auth OK for alias as alice (imap) from 192.0.2.30`, "alice", "192.0.2.30", "unknown", "robin-proxy-imap"},
		{"robin proxy journal", `2026-12-06T13:36:27Z host robin[42]: endpoints.MailProxyAuthHandler Proxy auth OK for alias as alice (pop3) from 2001:db8::30 PRIORITY=6`, "alice", "2001:db8::30", "unknown", "robin-proxy-pop3"},
		{"robin proxy failed", `endpoints.MailProxyAuthHandler Proxy auth failed for alice (imap) from 192.0.2.30`, "", "", "", ""},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			event, failed, _ := classifySecurityLine(test.line, nil)
			if event.User != test.user || event.SourceIP != test.ip || event.AuthMethod != test.method || event.Process != test.process || failed != "" {
				t.Fatalf("unexpected classification: %+v, %q", event, failed)
			}
			if test.ip == "" {
				if event.Type != "" || event.Line != "" {
					t.Fatalf("non-login produced an event: %+v", event)
				}
				return
			}
			if event.Type != "mailbox_login" || event.Line != "Successful mailbox authentication (details redacted)" {
				t.Fatalf("mailbox evidence is not normalized and redacted: %+v", event)
			}
			if test.process == "robin-smtp" {
				want, _ := time.Parse(time.RFC3339Nano, "2026-12-06T13:36:27.937Z")
				if !event.ObservedAt.Equal(want) {
					t.Fatalf("lost actual authentication time: %v", event.ObservedAt)
				}
			}
		})
	}
}

func TestHostSecurityRobinCursorEncryptsFragments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.json")
	data := securityLogState{AgentID: "fixture", Windows: map[string]*securityCounterWindow{}, RobinCursor: &logCursor{
		Key: "docker:containers|robin|", Containers: map[string]dockerLogCursor{
			"id": {Partials: map[string]dockerLogPartial{"stdout": {Text: "AUTH SECRET", Time: time.Now().UTC()}}},
		},
	}}
	if err := saveHostSecurityLog(path, &data); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(raw), "AUTH SECRET") || !strings.Contains(string(raw), `"encrypted"`) {
		t.Fatalf("unprotected Docker fragment: %s, %v", raw, err)
	}
	if data.RobinCursor.Containers["id"].Partials["stdout"].Text != "AUTH SECRET" {
		t.Fatal("saving mutated the live cursor")
	}
	var restored securityLogState
	if err := json.Unmarshal(raw, &restored); err != nil {
		t.Fatal(err)
	}
	cursor, err := transformHostSecurityRobinCursor(path, &restored, false)
	if err != nil || cursor.Containers["id"].Partials["stdout"].Text != "AUTH SECRET" {
		t.Fatalf("fragment failed to round-trip: %v", err)
	}
	if err := os.Remove(path + ".key"); err != nil {
		t.Fatal(err)
	}
	if _, err := transformHostSecurityRobinCursor(path, &restored, false); err == nil {
		t.Fatal("missing encryption key was ignored")
	}
}

func TestHostSecurityJournalCanBeAbsent(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if hostSecurityJournalAvailable() {
		t.Fatal("journalctl unexpectedly found outside the configured PATH")
	}
	if _, _, err := readHostSecurityLog(context.Background(), nil); err != nil {
		t.Fatalf("missing journalctl should fall back to available auth files: %v", err)
	}
}

func TestHostSecurityRobinEventsShipWithoutJournalctl(t *testing.T) {
	dir := t.TempDir()
	logDir := filepath.Join(dir, "robin")
	if err := os.Mkdir(logDir, 0700); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(logDir, time.Now().UTC().Format("20060102")+".log")
	at := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	prefix := `INFO |` + at.Format("0102-150405000") + `|smtp|robin.audit|session|||event=authentication_success protocol=smtp remote_ip=192.0.2.30 username=`
	suffix := ` auth_method=PLAIN observed_at=`
	if err := os.WriteFile(logPath, []byte(prefix+`"old@example.test"`+suffix+at.Format(time.RFC3339Nano)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("ROBIN_AGENT_ROBIN_LOG_DIR", logDir)

	received := make(chan securityEventBatch, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var batch securityEventBatch
		if err := json.NewDecoder(req.Body).Decode(&batch); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		received <- batch
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	data := securityLogState{AgentID: "fixture", Windows: map[string]*securityCounterWindow{}}
	path := filepath.Join(dir, "events.json")
	send := func() {
		t.Helper()
		if err := shipHostSecurityEvents(context.Background(), server.Client(), config{adminURL: server.URL},
			state{AgentID: "fixture"}, securityConfig{}, path, &data); err != nil {
			t.Fatal(err)
		}
	}
	send()

	file, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(file, prefix+`"fixture@example.test"`+suffix+at.Format(time.RFC3339Nano)); err != nil {
		file.Close()
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(file, prefix+`"future@example.test"`+suffix+time.Now().UTC().Add(10*time.Minute).Format(time.RFC3339Nano)); err != nil {
		file.Close()
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	send()
	send()
	var events []securityEvent
	for len(received) > 0 {
		batch := <-received
		events = append(events, batch.Events...)
	}
	if len(events) != 1 || events[0].Type != "mailbox_login" || events[0].Process != "robin-smtp" ||
		events[0].User != "fixture@example.test" || events[0].SourceIP != "192.0.2.30" ||
		!events[0].ObservedAt.Equal(at) {
		t.Fatalf("expected one new, valid Robin authentication event, got %+v", events)
	}
}

func TestHostSecurityRobinDatedLogsStayBoundedAcrossRotation(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ROBIN_AGENT_ROBIN_LOG_DIR", dir)
	active := filepath.Join(dir, "20261206.log")
	if err := os.WriteFile(active, []byte("old authentication record\n"), 0600); err != nil {
		t.Fatal(err)
	}
	initial, _, err := readHostSecurityRobinLog(context.Background(), nil)
	if err != nil || initial == nil || !initial.Reset {
		t.Fatalf("initial source position: %+v, %v", initial, err)
	}
	record := "endpoints.MailProxyAuthHandler Proxy auth OK for alias as alice (imap) from 192.0.2.30\n"
	file, err := os.OpenFile(active, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString(strings.Repeat(record, hostSecurityReadLines+1))
	if closeErr := file.Close(); err != nil || closeErr != nil {
		t.Fatalf("append log: %v, %v", err, closeErr)
	}
	oldTime := time.Now().Add(-time.Hour)
	if err := os.Chtimes(active, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "20261207.log"), []byte(record), 0600); err != nil {
		t.Fatal(err)
	}
	batch, more, err := readHostSecurityRobinLog(context.Background(), &initial.Next)
	if err != nil || batch == nil || batch.Reset || !more || len(batch.Lines) != hostSecurityReadLines {
		t.Fatalf("read budget or rotation changed: %+v, %v, %v", batch, more, err)
	}
	last, _, err := readHostSecurityRobinLog(context.Background(), &batch.Next)
	if err != nil || last == nil || last.Reset || len(last.Lines) != 1 {
		t.Fatalf("rotation lost unread records: %+v, %v", last, err)
	}
	rotated, _, err := readHostSecurityRobinLog(context.Background(), &last.Next)
	if err != nil || rotated == nil || rotated.Reset || len(rotated.Lines) != 1 {
		t.Fatalf("new dated file was skipped: %+v, %v", rotated, err)
	}
	for _, line := range append(append(batch.Lines, last.Lines...), rotated.Lines...) {
		if line != strings.TrimSuffix(record, "\n") {
			t.Fatalf("replayed old records or corrupted authentication: %q", line)
		}
	}
}

func TestHostSecurityCombinedSourcesRespectBatchLimit(t *testing.T) {
	input := &securityEventBatch{Version: 1, BatchID: strings.Repeat("a", 64), Counters: []securityCounter{{Successful: 3}}}
	for i := 0; i < 1500; i++ {
		input.Events = append(input.Events, securityEvent{ID: strconv.Itoa(i)})
	}
	var events []securityEvent
	var counters []securityCounter
	ids := map[string]bool{}
	for _, batch := range boundedHostSecurityBatches(input) {
		if len(batch.Events) > 500 || len(batch.Counters) > 1000 || ids[batch.BatchID] {
			t.Fatalf("invalid or duplicate batch: %s, %d events", batch.BatchID, len(batch.Events))
		}
		ids[batch.BatchID] = true
		events = append(events, batch.Events...)
		counters = append(counters, batch.Counters...)
	}
	if len(events) != len(input.Events) || len(counters) != 1 || counters[0].Successful != 3 {
		t.Fatal("splitting lost events or counters")
	}
	for i, event := range events {
		if event.ID != strconv.Itoa(i) {
			t.Fatal("splitting changed event identity or order")
		}
	}
}

func TestHostSecurityRobinCollectionAndRetry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("journalctl fixture requires a Unix shell")
	}
	dir := t.TempDir()
	logDir := filepath.Join(dir, "robin")
	if err := os.Mkdir(logDir, 0700); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(logDir, "20261206.log")
	if err := os.WriteFile(logPath, []byte("INFO |1206-133000000|main|robin.main||||started\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROBIN_AGENT_ROBIN_LOG_DIR", logDir)
	initial, _, err := readHostSecurityRobinLog(context.Background(), nil)
	if err != nil || initial == nil || !initial.Reset {
		t.Fatalf("initial Robin cursor: %+v, %v", initial, err)
	}
	at := time.Now().UTC().Add(-2 * time.Minute).Truncate(time.Millisecond)
	robin := `INFO |1206-133627937|smtp|robin.audit|session|||event=authentication_success protocol=smtp remote_ip=192.0.2.30 username="sudo@example.test" auth_method=PLAIN observed_at=` + at.Format(time.RFC3339Nano)
	cyrus := `login: client [2001:db8::30] alice PLAIN+TLS User logged in`
	for i, message := range []string{cyrus, robin} {
		raw, err := json.Marshal(map[string]string{
			"__CURSOR": strconv.Itoa(i), "__REALTIME_TIMESTAMP": strconv.FormatInt(time.Now().UnixMicro(), 10),
			"SYSLOG_IDENTIFIER": "cyrus/imap", "_PID": "42", "MESSAGE": message,
		})
		if err != nil {
			t.Fatal(err)
		}
		script := filepath.Join(dir, "journalctl")
		flag := os.O_CREATE | os.O_WRONLY | os.O_APPEND
		file, err := os.OpenFile(script, flag, 0700)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if _, err := fmt.Fprintln(file, "#!/bin/sh"); err != nil {
				file.Close()
				t.Fatal(err)
			}
		}
		_, err = fmt.Fprintf(file, "printf '%%s\\n' '%s'\n", raw)
		if closeErr := file.Close(); err != nil || closeErr != nil {
			t.Fatalf("journal fixture: %v, %v", err, closeErr)
		}
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	file, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fmt.Fprintln(file, robin+"\nendpoints.MailProxyAuthHandler Proxy auth OK for alias as alice (imap) from 192.0.2.31\ncyrus/imap[42]: "+cyrus)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		t.Fatalf("append logs: %v, %v", err, closeErr)
	}
	received := make(chan securityEventBatch, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var batch securityEventBatch
		if err := json.NewDecoder(req.Body).Decode(&batch); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		received <- batch
		if len(received) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer server.Close()
	data := securityLogState{
		AgentID: "fixture", Windows: map[string]*securityCounterWindow{}, LastClosedMinute: time.Now().UTC().Truncate(time.Minute),
		Cursor: &logCursor{Key: "host-journal", Journal: "before"}, RobinCursor: &initial.Next,
	}
	path := filepath.Join(dir, "events.json")
	send := func() error {
		return shipHostSecurityEvents(context.Background(), server.Client(), config{adminURL: server.URL},
			state{AgentID: "fixture"}, securityConfig{}, path, &data)
	}
	if err := send(); err == nil || data.Pending == nil {
		t.Fatal("failed delivery did not retain its batch")
	}
	if len(data.Pending.Events) != 3 {
		t.Fatalf("overlapping sources duplicated or lost logins: %+v", data.Pending.Events)
	}
	for _, event := range data.Pending.Events {
		if event.Process == "robin-smtp" && !event.ObservedAt.Equal(at) {
			t.Fatal("journal observation replaced the authentication timestamp")
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data = securityLogState{}
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	if err := send(); err != nil || data.Pending != nil || len(received) != 2 {
		t.Fatalf("retry after restart failed: %v", err)
	}
	first, second := <-received, <-received
	if first.BatchID != second.BatchID {
		t.Fatal("retry changed batch identity")
	}
	for i, event := range first.Events {
		if event.ID != second.Events[i].ID {
			t.Fatal("retry changed event identity")
		}
	}
}

func TestHostSecurityIntegrityDetectsChanges(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "settings")
	if err := os.WriteFile(target, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "private"), []byte("-----BEGIN OPENSSH PRIVATE KEY-----"), 0600); err != nil {
		t.Fatal(err)
	}
	before := securityIntegrity(context.Background(), []string{dir}, 10, 1024)
	if err := os.WriteFile(target, []byte("second"), 0600); err != nil {
		t.Fatal(err)
	}
	after := securityIntegrity(context.Background(), []string{dir}, 10, 1024)
	if !before.Complete || len(after.Items) != 1 || before.RootHash == after.RootHash || after.Items[0].ID != target {
		t.Fatalf("unexpected integrity result: %+v", after)
	}
	degraded := securitySectionResult(nil, errors.Join(fs.ErrPermission, fs.ErrNotExist))
	if degraded.Status != "not_permitted" || degraded.Complete {
		t.Fatalf("unexpected degraded result: %+v", degraded)
	}
}

func TestHostSecurityIntegritySkipsPrivateMarkerAcrossChunks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fixture")
	const chunk = 32 << 10
	contents := strings.Repeat("a", chunk-5) + "PRIVATE KEY-----"
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	digest, read, err := securityIntegrityHash(context.Background(), path, 2*chunk, make([]byte, chunk))
	if err != nil || digest != "" || read != int64(len(contents)) {
		t.Fatalf("private marker was not excluded: digest=%q bytes=%d err=%v", digest, read, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := securityIntegrityHash(ctx, path, 2*chunk, make([]byte, chunk)); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled integrity collection returned %v", err)
	}
}

func BenchmarkHostSecuritySnapshotInventory(b *testing.B) {
	directory := b.TempDir()
	for i := 0; i < 10000; i++ {
		if err := os.WriteFile(filepath.Join(directory, fmt.Sprintf("file-%05d", i)), []byte("sample content"), 0600); err != nil {
			b.Fatal(err)
		}
	}
	line := "ssh-ed25519 " + fixtureSecurityKey() + " fixture"
	var listeners strings.Builder
	for i := 0; i < 200; i++ {
		fmt.Fprintf(&listeners, "tcp LISTEN 0 128 0.0.0.0:%d 0.0.0.0:*\n", 8000+i)
	}
	b.ResetTimer()
	for b.Loop() {
		for k := 0; k < 50; k++ {
			parseSecurityKey(line, "fixture", "/home/fixture/.ssh/authorized_keys")
		}
		if len(securityListeners(listeners.String(), [2]int{32768, 60999})) != 200 {
			b.Fatal("listener fixture not parsed")
		}
		section := securityIntegrity(context.Background(), []string{directory}, 10000, 1<<20)
		if !section.Complete || len(section.Items) != 10000 {
			b.Fatalf("incomplete manifest: %d", len(section.Items))
		}
	}
}

func TestHostSecurityListenerOwnerIgnoresInheritingWorkers(t *testing.T) {
	// PIDs have wrapped: the workers have lower PIDs than master.
	parents := map[int]int{997352: 1, 288372: 997352, 285139: 997352}
	previous := processParent
	processParent = func(pid int) (int, bool) { parent, ok := parents[pid]; return parent, ok }
	t.Cleanup(func() { processParent = previous })
	busy := `tcp LISTEN 0 100 0.0.0.0:25 0.0.0.0:* users:(("smtpd",pid=285139,fd=6),("smtpd",pid=288372,fd=6),("master",pid=997352,fd=13))`
	idle := `tcp LISTEN 0 100 0.0.0.0:25 0.0.0.0:* users:(("master",pid=997352,fd=13))`
	for _, raw := range []string{busy, idle} {
		items := securityListeners(raw, [2]int{32768, 60999})
		if len(items) != 1 || items[0].Value.(map[string]any)["process"] != "master" {
			t.Fatalf("listener owner = %+v", items)
		}
	}
	parents[413335] = 1
	for _, raw := range []string{
		`tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=413335,fd=3),("systemd",pid=1,fd=115))`,
		`tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("systemd",pid=1,fd=115),("sshd",pid=413335,fd=3))`,
	} {
		if got := listenerOwner(raw); got != "sshd" {
			t.Fatalf("socket-activated owner = %q", got)
		}
	}
	if got := listenerOwner(`tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("systemd",pid=1,fd=115))`); got != "systemd" {
		t.Fatalf("idle socket-activated owner = %q", got)
	}
	if got := listenerOwner(`tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",fd=3))`); got != "sshd" {
		t.Fatalf("owner without a PID = %q", got)
	}
}

func TestHostSecurityUnitsSkipSnapRevisionMounts(t *testing.T) {
	raw := "snap-core22-2045.mount enabled enabled\n" +
		"snap.mesa-2404.component-monitor.service enabled enabled\n" +
		"snapd.service enabled enabled\n" +
		"ssh.service enabled enabled\n"
	var units []string
	for _, item := range securityUnits(raw) {
		units = append(units, item.ID)
	}
	if strings.Join(units, ",") != "snap.mesa-2404.component-monitor.service,snapd.service,ssh.service" {
		t.Fatalf("units = %v", units)
	}
}

func TestHostSecurityEphemeralUDPListeners(t *testing.T) {
	previous := processParent
	processParent = func(int) (int, bool) { return 1, true }
	t.Cleanup(func() { processParent = previous })
	ephemeral := [2]int{32768, 60999}
	before := `udp UNCONN 0 0 0.0.0.0:5353 0.0.0.0:* users:(("avahi-daemon",pid=900,fd=12))
udp UNCONN 0 0 0.0.0.0:33077 0.0.0.0:* users:(("avahi-daemon",pid=900,fd=14))
udp UNCONN 0 0 0.0.0.0:41000 0.0.0.0:* users:(("avahi-daemon",pid=900,fd=15))
tcp LISTEN 0 128 0.0.0.0:40000 0.0.0.0:* users:(("app",pid=910,fd=3))`
	after := strings.NewReplacer("33077", "46764", "41000", "55506").Replace(before)
	ids := func(raw string) map[string]any {
		got := map[string]any{}
		for _, item := range securityListeners(raw, ephemeral) {
			got[item.ID] = item.Value.(map[string]any)["port"]
		}
		return got
	}
	first, second := ids(before), ids(after)
	want := map[string]any{"udp|0.0.0.0|5353": 5353, "udp|0.0.0.0|ephemeral|avahi-daemon": nil, "tcp|0.0.0.0|40000": 40000}
	if fmt.Sprint(first) != fmt.Sprint(want) || fmt.Sprint(second) != fmt.Sprint(want) {
		t.Fatalf("listeners before = %v, after = %v", first, second)
	}
	other := before + "\n" + `udp UNCONN 0 0 0.0.0.0:50900 0.0.0.0:* users:(("rogue",pid=920,fd=4))`
	if _, ok := ids(other)["udp|0.0.0.0|ephemeral|rogue"]; !ok {
		t.Fatal("a new process on an ephemeral UDP port is not reported")
	}
}

func TestHostSecurityCounters(t *testing.T) {
	windows := map[string]*securityCounterWindow{}
	now := time.Date(2026, 11, 19, 10, 0, 30, 0, time.UTC)
	securityRecordCounter(windows, now, "failed_password", "192.0.2.17")
	securityRecordCounter(windows, now.Add(time.Second), "failed_key", "192.0.2.17")
	securityRecordCounter(windows, now.Add(2*time.Second), "invalid_user", "192.0.2.18")
	securityRecordCounter(windows, now.Add(3*time.Second), "login", "")
	bucket := windows["2026-11-19T10:00:00Z"]
	if bucket.Counter.DistinctFailedSources != 2 || bucket.Counter.Successful != 1 || bucket.Counter.FailedKey != 1 || bucket.Counter.FailedPassword != 1 || bucket.Counter.InvalidUser != 1 {
		t.Fatalf("incorrect counters: %+v", bucket.Counter)
	}
}
