#!/usr/bin/env bash
# End-to-end test for Robin Agent's SSH gate. Needs Docker with IPv6 networks.
# Takes about ten minutes and removes everything it creates.
set -euo pipefail
cd "$(dirname "$0")"

compose() { docker compose "$@"; }
TARGET4=10.250.250.20
TARGET6=fd42:5eed:5eed::20
failures=0

cleanup() {
  if [ "${KEEP:-}" != "1" ]; then
    compose down --volumes --rmi local --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

sql() { compose exec -T postgres psql -U robin -d robin -qtAc "$1"; }
agent_start() { compose exec -d -T "$@" target sh -c 'exec robin-agent >>/var/log/robin-agent.log 2>&1'; }
agent_stop() { compose exec -T target sh -c 'pkill -x robin-agent; while pgrep -x robin-agent >/dev/null; do sleep 0.2; done'; }
gate_mode() { sql "SELECT ssh_gate_json->>'mode' FROM fleet_agents WHERE agent_id = 'gate-target'"; }
grant() { sql "INSERT INTO ssh_access_grants (network, agent_id, reason, expires_at) VALUES ('$1', 'gate-target', '${2:-test}', now() + interval '1 hour')"; }

# connects CLIENT ADDRESS: whether a new TCP connection to port 22 succeeds.
connects() {
  if [ "$1" = target ]; then
    compose exec -T target nc -z -w 3 "$2" 22 >/dev/null 2>&1
  else
    compose exec -T "$1" nc -z -w 3 "$2" 22 >/dev/null 2>&1
  fi
}

pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; failures=$((failures + 1)); }
expect_open() { if connects "$2" "$3"; then pass "$1"; else fail "$1"; fi; }
expect_closed() { if connects "$2" "$3"; then fail "$1"; else pass "$1"; fi; }

# wait_for SECONDS DESCRIPTION COMMAND...: retries COMMAND until it succeeds.
wait_for() {
  local limit=$1 what=$2
  local deadline=$((SECONDS + limit))
  shift 2
  until "$@"; do
    if [ $SECONDS -ge $deadline ]; then
      fail "$what (gave up after ${limit}s)"
      return 0
    fi
    sleep 2
  done
  pass "$what"
}
mode_is() { [ "$(gate_mode)" = "$1" ]; }
# Clears the last reported state, so the next mode check waits for a new report.
forget_mode() { sql "UPDATE fleet_agents SET ssh_gate_json = NULL WHERE agent_id = 'gate-target'"; }
not_connects() { ! connects "$@"; }

echo "Building and starting"
compose up -d --build --wait --quiet-pull
agent_start

echo "Enforcing with no grants"
wait_for 90 "gate reports enforcing" mode_is enforcing
expect_closed "unknown client refused (IPv4)" client-b $TARGET4
expect_closed "unknown client refused (IPv6)" client-b $TARGET6
expect_open "break-glass client admitted (IPv4)" client-c $TARGET4
expect_open "break-glass client admitted (IPv6)" client-c $TARGET6
expect_open "loopback admitted (IPv4)" target 127.0.0.1
expect_open "loopback admitted (IPv6)" target ::1

echo "Granting one address"
grant 10.250.250.31/32
wait_for 60 "granted client admitted" connects client-a $TARGET4
expect_closed "granted IPv4 address doesn't admit the client's IPv6" client-a $TARGET6
expect_closed "other clients still refused" client-b $TARGET4

echo "Revoking keeps open sessions"
compose exec -d -T client-a sh -c "sleep 600 | nc $TARGET4 22 >/dev/null"
sleep 3
sql "DELETE FROM ssh_access_grants WHERE network = '10.250.250.31/32'"
wait_for 60 "revoked client refused" not_connects client-a $TARGET4
if compose exec -T target ss -Htn state established "( sport = :22 )" | grep -q 10.250.250.31; then
  pass "open session survived the revoke"
else
  fail "open session survived the revoke"
fi

echo "Opening to everyone, overlapping a narrower grant"
grant 10.250.250.31/32 narrow
grant 0.0.0.0/0 open
grant ::/0 open
wait_for 60 "everyone admitted (IPv4)" connects client-b $TARGET4
expect_open "everyone admitted (IPv6)" client-b $TARGET6
sql "DELETE FROM ssh_access_grants WHERE reason = 'open'"
wait_for 60 "closed again after removing the open grant" not_connects client-b $TARGET4
expect_open "narrower grant still admitted" client-a $TARGET4

echo "A list that can't be built opens the gate"
sql "INSERT INTO ssh_access_grants (network, agent_id, reason, expires_at)
  SELECT ('10.' || (n / 65536) || '.' || (n / 256 % 256) || '.' || (n % 256))::cidr, 'gate-target', 'bulk', now() + interval '1 hour'
  FROM generate_series(1, 16500) n"
wait_for 90 "gate reports open_error" mode_is open_error
expect_open "unknown client admitted while open" client-b $TARGET4
sql "DELETE FROM ssh_access_grants WHERE reason = 'bulk'"
wait_for 90 "gate enforces again" mode_is enforcing
expect_closed "unknown client refused again" client-b $TARGET4

echo "Agent restart keeps the gate closed"
agent_stop
forget_mode
agent_start
expect_closed "refused right after restart" client-b $TARGET4
wait_for 90 "agent back to enforcing" mode_is enforcing

echo "Agent stopped: the kernel opens the gate after FAIL_OPEN_AFTER (1m)"
agent_stop
expect_closed "still refused right after the agent stopped" client-b $TARGET4
wait_for 100 "admitted once the armed timeout expired" connects client-b $TARGET4
agent_start
wait_for 60 "refused again after the agent came back" not_connects client-b $TARGET4

echo "Robin Admin unreachable: the gate opens after FAIL_OPEN_AFTER"
compose stop server >/dev/null
forget_mode
expect_closed "still refused right after the outage began" client-b $TARGET4
wait_for 100 "admitted once the outage outlasted the window" connects client-b $TARGET4
compose start server >/dev/null
wait_for 120 "enforcing again after Robin Admin came back" mode_is enforcing
expect_closed "refused again" client-b $TARGET4

echo "Disabling the gate removes its table"
agent_stop
forget_mode
agent_start -e ROBIN_AGENT_SSH_GATE=0
wait_for 90 "gate reports disabled" mode_is disabled
if compose exec -T target nft list tables | grep -q robin_agent_ssh_gate; then
  fail "table removed"
else
  pass "table removed"
fi
expect_open "unknown client admitted with the gate off" client-b $TARGET4

echo
if [ $failures -gt 0 ]; then
  echo "$failures check(s) failed"
  compose logs --no-color --tail 50 server >&2 || true
  compose exec -T target tail -n 50 /var/log/robin-agent.log >&2 || true
  exit 1
fi
echo "All checks passed"
