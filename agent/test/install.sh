#!/bin/sh
# Tests agent/install.sh. It installs files under /etc and /usr/local, so run
# it only in a throwaway container:
#   docker run --rm -v "$PWD/agent:/agent:ro" alpine:3.25 sh /agent/test/install.sh
set -eu
[ -f /.dockerenv ] || { echo "run this in a throwaway container" >&2; exit 1; }

env_file=/etc/robin-agent/agent.env
unit=/etc/systemd/system/robin-agent.service
mirror=/tmp/mirror
calls=/tmp/calls
fail() { echo "FAIL: $*" >&2; exit 1; }
has() { grep -qxF "$2" "$1" || fail "$1 lacks \"$2\""; }

# Stand-ins: systemctl records its calls, and curl reads the mirror from disk.
mkdir -p /run/systemd/system /etc/systemd/system "$mirror"
printf '#!/bin/sh\necho "$*" >> %s\n' "$calls" > /usr/bin/systemctl
printf '#!/bin/sh\ncp "%s/${2##*/}" "$4"\n' "$mirror" > /usr/bin/curl
chmod 0755 /usr/bin/systemctl /usr/bin/curl

case "$(uname -m)" in x86_64) arch=amd64 ;; *) arch=arm64 ;; esac
asset="robin-agent-linux-$arch"
publish() { # version
  printf '#!/bin/sh\necho "robin-agent %s"\n' "$1" > "$mirror/$asset"
  (cd "$mirror" && sha256sum "$asset" > SHA256SUMS.agent)
}
run() { : > "$calls"; env ROBIN_AGENT_DOWNLOAD_BASE=https://mirror.example.test "$@" sh /agent/install.sh; }
installed() { [ "$(robin-agent)" = "robin-agent $1" ] || fail "installed $(robin-agent), want $1"; }

publish 1
run ROBIN_ADMIN_URL=https://admin.example.test ROBIN_AGENT_ID=one ROBIN_ENROLLMENT_TOKEN=first
installed 1
has "$env_file" ROBIN_AGENT_ID=one
[ "$(stat -c %a "$env_file")" = 600 ] || fail "agent.env is readable by others"

# A second run upgrades and restarts, and keeps what was set by hand.
echo 'ROBIN_AGENT_APPLY_ONLY=1' >> "$env_file"
sed -i 's/^Type=simple$/Type=simple\nUser=robin-agent/' "$unit"
publish 2
run
installed 2
has "$calls" "restart robin-agent.service"
has "$env_file" ROBIN_ENROLLMENT_TOKEN=first
has "$env_file" ROBIN_AGENT_APPLY_ONLY=1
has "$unit" User=robin-agent

# A new agent for the same host replaces its settings only.
run ROBIN_ADMIN_URL=https://admin.example.test ROBIN_AGENT_ID=two ROBIN_ENROLLMENT_TOKEN=second
has "$env_file" ROBIN_AGENT_ID=two
has "$env_file" ROBIN_ENROLLMENT_TOKEN=second
has "$env_file" ROBIN_AGENT_APPLY_ONLY=1
[ "$(grep -c '^ROBIN_AGENT_ID=' "$env_file")" = 1 ] || fail "ROBIN_AGENT_ID is set twice"

# Nothing is installed when the download cannot be verified.
refuses() {
  if run; then fail "installed $1"; fi
  installed 2
  [ ! -s "$calls" ] || fail "touched the service with $1"
}
publish 3
rm "$mirror/SHA256SUMS.agent"
refuses "a binary without checksums"
echo "0000 another-asset" > "$mirror/SHA256SUMS.agent"
refuses "a binary its checksums do not name"
printf '%064d  %s\n' 0 "$asset" > "$mirror/SHA256SUMS.agent"
refuses "a binary with another checksum"

# Without systemd nothing restarts the agent, so the operator is told to.
publish 4
rmdir /run/systemd/system
run 2>&1 | grep -q "keeps the version it was started with: restart it" || fail "no word on restarting the agent"
installed 4
[ ! -s "$calls" ] || fail "called systemctl without systemd"

echo "install.sh: all checks passed"
