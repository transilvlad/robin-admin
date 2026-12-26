# Robin Agent deployment

Start with the [Robin Agent overview](agent.md) for what the companion app does,
when it is needed, and its permissions model. This guide covers obtaining,
installing, and enrolling `robin-agent`, its environment settings, and command
delivery.

After enrollment, use the [co-location and collector guide](agent-co-location.md)
to assign service responsibilities and configure local tools, container access,
and log sources. Optional Linux inventory and security collection are covered
in [Host security telemetry](host-security.md).

## Where the binary comes from

`robin-agent` lives in the `agent/` directory of the robin-admin repository.

- **GitHub Releases (CI-built):** every `v*` tag builds `robin-agent-<os>-<arch>`
  for linux/darwin × amd64/arm64 with a `SHA256SUMS.agent`, attached to the
  robin-admin release (`.github/workflows/agent-release.yml` builds them,
  `release.yml` attaches them).
- **Container image:** `ghcr.io/transilvlad/robin-admin-agent:<version>` (multi-arch).
- **From source:** from the robin-admin checkout, run `cd agent && CGO_ENABLED=0 go build -o robin-agent .`

The Fleet enrollment page reads its image, installer, release-asset, and guide
URLs from **Administration -> Integrations -> Agent deployment artifacts**. Use
those settings to point snippets at an internal mirror, pinned image, or forked
robin-admin release source.
Commands preserve the client build's path prefix (for example `/admin`). Missing
settings block issuing enrollment commands rather than substituting frontend
defaults. Automatic certificate exceptions apply only to exact localhost/loopback
destinations, not hostnames that merely contain `localhost`.

## Enrolling

1. In robin-admin open **Fleet → Agents**, create an agent named for the host.
2. Copy the one-time enrollment command it shows (the page offers Docker,
   Compose, systemd, and manual variants — all with the token filled in).
3. Run it on the host. The agent exchanges the token for a long-lived credential
   (cached in its state dir) and checks in. The enrollment token is single-use
   and short-lived; use **New token** if it expires before you enroll.

An enrolled agent keeps its credential. It uses the ID and token (or credential)
in its environment again when the ID is not the one it enrolled with, or when
Robin Admin rejects its credential. It goes on with the one it has until Robin
Admin has accepted a heartbeat with the other, and tries again at each interval;
only a refused token waits for a restart of the agent. So after you delete and recreate an agent,
or to move a host to another one, run the new enrollment command on the host:
for Docker, remove the old container first and keep its state volume. The agent
applies and reports the config of its services again.

## Deployment methods

### 1. systemd on the host (recommended for co-located mail servers)

```bash
curl -fsSL https://raw.githubusercontent.com/transilvlad/robin-admin/main/agent/install.sh \
  | sudo ROBIN_ADMIN_URL=https://admin.example.com \
         ROBIN_AGENT_ID=<id> ROBIN_ENROLLMENT_TOKEN=<token> sh
```

The installer detects the OS/arch, downloads + checksum-verifies the release
binary, installs `/usr/local/bin/robin-agent`, writes `/etc/robin-agent/agent.env`
(0600), and enables a `robin-agent.service` unit. It installs nothing when it
cannot verify the checksum. Re-running upgrades in place and restarts the
service; the cached credential means no token is needed again. Settings you do
not pass keep their value in `agent.env`, and an existing unit file is not
changed.

Manage it with `systemctl status robin-agent` and `journalctl -u robin-agent`.
The unit runs as **root** by default so it can write managed config and run the
service tools (`doveadm`, `postqueue`, `postsuper`, `postcat`, `postfix reload`, …). For an
observability-only agent, set `User=` to a low-privilege account with read access
to the logs/sockets it needs. Put such changes in a drop-in, with
`systemctl edit robin-agent`.

For a busy log source, use a systemd drop-in to keep the agent's resource use
bounded; tune these values for the host rather than relying on binary defaults:

```ini
[Service]
MemoryMax=100M
CPUQuota=5%
Nice=10
IOSchedulingClass=idle
```

### 2. Docker / Compose sidecar

```bash
docker run -d --name robin-agent --restart unless-stopped \
  -e ROBIN_ADMIN_URL=https://admin.example.com \
  -e ROBIN_AGENT_ID=<id> -e ROBIN_ENROLLMENT_TOKEN=<token> \
  -v robin-agent-state:/var/lib/robin-agent \
  ghcr.io/transilvlad/robin-admin-agent:latest
```

To manage a service running in another container, give the agent the Docker CLI
and socket and set `ROBIN_AGENT_EXEC_PREFIX=<serviceId>=docker exec <container>`
so it runs `doveadm`/`postqueue`/`postfix` inside that container, and copies
rendered config into it before reloading; point
`ROBIN_AGENT_<TYPE>_LOG_CONTAINER` at it when the service logs to its console.

Alternatively run the agent inside the service image. For metrics-only over the network
(Redis/Postgres), prefer **direct mode** instead of an agent.

Compose:

```yaml
services:
  robin-agent:
    image: ghcr.io/transilvlad/robin-admin-agent:latest
    restart: unless-stopped
    environment:
      ROBIN_ADMIN_URL: https://admin.example.com
      ROBIN_AGENT_ID: <id>
      ROBIN_ENROLLMENT_TOKEN: <token>
    volumes:
      - robin-agent-state:/var/lib/robin-agent
volumes:
  robin-agent-state:
```

#### Replicas

When a service runs in several containers behind one name, such as the
suite's `scanner-replicas` profile, list its service ID once per container:

```
ROBIN_AGENT_EXEC_PREFIX=rspamd=docker exec suite-rspamd,rspamd=docker exec suite-rspamd-2
```

Config apply copies rendered files into every replica's container, validates
in each before reloading any, and restores every container when one rejects the
config. When it cannot put a file back, it reports the failure, and before it
applies anything else to that service it puts that file back first; until then it
does not report an earlier config as applied, even when you go back to that one.
Reloads run in each running replica and report every one that fails.
A replica whose container does not exist is skipped, so the entry can stay
when its profile is off; a stopped one gets the files without running
anything, and loads them when it starts. A service that reads its config only
at start, ClamAV, is restarted one container at a time, each once the last
answers again, and only a container whose files the apply changes, so with
replicas scanning goes on. With one running container clamd does not scan
while it restarts, and the apply result says so. Collectors, probes and every other command
use the first entry.

### 3. Kubernetes

Run it as a **DaemonSet** (one agent per node) or a **sidecar** in the mail
service's pod, with the enrollment token from a Secret and a `hostPath`/PVC for
`/var/lib/robin-agent`. The agent needs whatever the managed service needs
(config mount + tooling); mirror the co-location notes above.

### 4. Manual / restricted networks / air-gapped (outage fallback)

When the host can't reach GitHub (or during an outage), install by hand:

```bash
# On a machine with access, download + verify, then copy both files over:
os=linux; arch=amd64                    # match the target
curl -fsSLO https://github.com/transilvlad/robin-admin/releases/latest/download/robin-agent-${os}-${arch}
curl -fsSLO https://github.com/transilvlad/robin-admin/releases/latest/download/SHA256SUMS.agent
sha256sum -c --ignore-missing SHA256SUMS.agent

# On the target host:
install -m 0755 robin-agent-${os}-${arch} /usr/local/bin/robin-agent
```

Then run it under the systemd unit above, or point the installer at an **internal
mirror** of the release assets:

```bash
curl -fsSL .../install.sh | sudo ROBIN_AGENT_DOWNLOAD_BASE=https://mirror.internal/robin-agent \
  ROBIN_ADMIN_URL=... ROBIN_AGENT_ID=... ROBIN_ENROLLMENT_TOKEN=... sh
```

If robin-admin itself uses a self-signed certificate on an internal network, add
`ROBIN_AGENT_INSECURE=1` (drop it once a trusted certificate is in place).

### Proxies and plain HTTP

The agent reaches Robin Admin through the proxy named by `HTTPS_PROXY` or
`HTTP_PROXY`, unless `NO_PROXY` lists Robin Admin's host. Services it collects
from are always asked directly. With an `http://` address other than localhost it logs a
warning at start: its credential and the config it is given, passwords and
private keys included, can be read on the network.

**Upgrading:** older agents ignored these variables and always connected
directly. On a host that sets them, check two things before you upgrade the agent:

- When the proxy cannot reach Robin Admin, as with an internal name, the agent
  goes offline. Add that host to `NO_PROXY`.
- With an `http://` address, the credential and the config pass through the
  proxy in clear text. Use `https://`, or add the host to `NO_PROXY`.

The agent sees the variables of its own service or container, not those of your
shell: look in `/etc/robin-agent/agent.env`, `systemctl show robin-agent -p
Environment`, or the container's environment.

## Environment reference

| Variable | Description |
|---|---|
| `ROBIN_ADMIN_URL` | robin-admin base URL the agent dials out to. |
| `ROBIN_AGENT_ID` / `ROBIN_ENROLLMENT_TOKEN` | From **Fleet → Agents**; needed to enroll, and to [enroll again](#enrolling). |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | Proxy used to reach Robin Admin. |
| `ROBIN_AGENT_CREDENTIAL` | A pre-provisioned long-lived credential — skips enrollment (for automated/reproducible fleets; see [agent-co-location.md](agent-co-location.md#provisioning-enrollment-vs-a-pre-set-credential)). |
| `ROBIN_AGENT_STATE` | Credential/state file (default `/var/lib/robin-agent/state.json`). Persist its directory to retain positions, pending batches, and the separate encryption key in `<state>.log-cursors.json.key`. Protect and back up the cursor and key together. The file is a secret: it holds the credential and, while a failed apply is not all rolled back, the previous config files, keys included. See [source retention and recovery limits](logs.md#source-retention-and-agent-recovery). |
| `ROBIN_AGENT_PROBE` | Comma list of `type=host:port` to TCP-probe for discovery. |
| `ROBIN_AGENT_MANAGED_ROOT` | Prefix for written config (default `/`; point at a staging dir to preview). |
| `ROBIN_AGENT_APPLY_ONLY` | `1` = deliver config but skip validate+reload (staging model). |
| `ROBIN_AGENT_APPLY_SERVICES` | Comma list of service IDs applied in full even with `ROBIN_AGENT_APPLY_ONLY=1` (the suite applies `suite-clamav`). |
| `ROBIN_AGENT_ROBIN_KEY_OWNER` | Owner (`user[:group]`, or a numeric `uid[:gid]` for a container) of the DKIM keys written for Robin, when its systemd unit or container does not tell. `_<SERVICE_ID>` suffix for one service. See [DKIM keys](dkim-keys.md#robin-agent-mode). |
| `ROBIN_AGENT_EXEC_PREFIX` | Comma list of `serviceId=prefix` prepended to a service's commands (e.g. `mail=docker exec mail`, `mx1=ssh mx1`). A service listed again names a replica; see [Replicas](#replicas). |
| `ROBIN_AGENT_<TYPE>_LOG_{UNIT,FILE,DIR,GLOB,CONTAINER,CONTAINER_LABEL,FILTER}` | Override a type's source. `CONTAINER` accepts exact names and `*`/`?` glob patterns separated by `;` (or `,`); `CONTAINER_LABEL` optionally filters by a Docker label selector. json-file logs are read directly when the path is accessible. See [Docker fragment safeguards](logs.md#fleet-agent-processing-and-health) for redaction and recovery limits. |
| `ROBIN_AGENT_LOG_<SERVICE_ID>_{UNIT,FILE,DIR,GLOB,CONTAINER,CONTAINER_LABEL,FILTER}` | The same for one service (id upper-cased, other characters as `_`), taking precedence over the type-level value. `FILTER` remains a simple substring include. |
| `ROBIN_AGENT_<TYPE>_LOG_{INCLUDE,EXCLUDE,MIN_LEVEL}` / `ROBIN_AGENT_LOG_<SERVICE_ID>_{INCLUDE,EXCLUDE,MIN_LEVEL}` | Semicolon-separated substring patterns, or `re:<Go-regexp>` patterns. Excludes win. `MIN_LEVEL` accepts DEBUG, INFO, WARN/WARNING, ERROR or FATAL; unrecognized lines are kept. |
| `ROBIN_AGENT_<TYPE>_LOG_{MASK,MASK_PRESETS}` / `ROBIN_AGENT_LOG_<SERVICE_ID>_{MASK,MASK_PRESETS}` | `MASK` is semicolon-separated `re:<pattern>=><replacement>` rules. Credential key/value, bearer-token, and `auth` masking are always enabled; `email` and `tokens` are opt-in. Unknown presets stop collection with a warning. Email masking retains the domain and replaces the local part with a stable short hash. |
| `ROBIN_AGENT_<TYPE>_LOG_{ENTRY_STARTS_WITH,ENTRY_MAX_LINES,ENTRY_MAX_BYTES}` / matching per-service names | Entry-start regex (default: timestamp), maximum entry lines (default 100), and bytes (default 65536). |
| `ROBIN_AGENT_<TYPE>_LOG_{RATE_PER_SECOND,RATE_BURST}` / matching per-service names | Optional per-second token bucket with a burst allowance, applied across each collection window. Idle credit is capped at the burst. The default burst is the rate or 1, whichever is larger; an explicit burst must be at least 1. Multiline entries spend one token per line and are never split; set the burst at least as high as the longest entry. Within each bounded read window, feasible higher-severity lines take priority over lower-severity lines, with a synthetic dropped-line summary. |
| `ROBIN_AGENT_SSH_GATE` | `1` = enforce [SSH access](host-security.md#ssh-access) grants on this host (Linux with `nft`). |
| `ROBIN_AGENT_SSH_GATE_BREAK_GLASS` | Comma list of addresses or CIDRs always allowed to SSH in. Required unless `ROBIN_AGENT_SSH_GATE_ALLOW_NO_BREAK_GLASS=1`. |
| `ROBIN_AGENT_SSH_GATE_PORTS` | Comma list of gated TCP ports (default `22`). |
| `ROBIN_AGENT_SSH_GATE_FAIL_OPEN_AFTER` | How long the gate stays closed without reaching Robin Admin (default `1h`, `1m`–`24h`). |
| `ROBIN_AGENT_INSECURE` | `1` = skip TLS verification (self-signed dev only). |
| Installer-only: `ROBIN_AGENT_VERSION`, `ROBIN_AGENT_REPO`, `ROBIN_AGENT_DOWNLOAD_BASE` | Pin a version, change the repo, or mirror assets internally. |

Example configuration for a Postal-like Compose project (generic selectors and
rules; no Postal-specific agent behavior):

```sh
ROBIN_AGENT_POSTFIX_LOG_CONTAINER='postal-*'
ROBIN_AGENT_POSTFIX_LOG_EXCLUDE='DEBUG;invalid line ending'
ROBIN_AGENT_POSTFIX_LOG_MASK_PRESETS='email;auth'
ROBIN_AGENT_POSTFIX_LOG_RATE_PER_SECOND=200
ROBIN_AGENT_POSTFIX_LOG_RATE_BURST=400
```

Credential, authentication, and bearer-token masking is on without a preset. At the measured
1.69 million lines/hour fixture, a 200 lines/second ceiling is at most 720,000
lines/hour (about 57% fewer lines); a purely line-proportional estimate is
about 100 MB/hour from 235 MB/hour before the DEBUG and invalid-ending
exclusions. Actual bytes depend on severity and message size, so measure with
the agent preview against the target service before treating that estimate as
a capacity commitment. For the four sample lines (two DEBUG, one invalid-ending
WARN, and one ERROR), the exclusions retain one of four: a 75% line reduction
before rate limiting.

`robin-agent logs preview --service <id> --type <type> --since 5m --limit 500`
prints masked entries without shipping them. Preview examines up to 100,000
recent raw lines and 16 MiB, then applies the requested output limit; its
counters describe the examined input rather than only the printed entries.
When changing a Docker selector, the agent starts the newly selected source
with a recent-tail reset. A legacy multi-container cursor did not record its
selector, so the agent warns and resets that source once during the upgrade.

The agent benchmark uses the real-shaped fixtures and reports CPU time and
allocations:

```sh
cd agent
go test -run '^$' -bench '^BenchmarkLog(PipelinePostalFixtures500LinesPerSecond|RateLimitOverBudget)$' -benchmem
```

On Linux, wrap the command with `/usr/bin/time -v` to capture process maximum
RSS during the soak. The target is below 5% of one core and 100 MiB RSS while
processing 500 lines/second.

## Command channel

Alongside its 30-second sync, the agent holds an outbound long-poll
(`GET /api/fleet/agent/commands`, ~25s) advertising the actions it can run for
the services it owns, and posts each result to
`POST /api/fleet/agent/commands/:id/result`. robin-admin sends only an action
name and validated arguments; the agent maps each to a fixed command (the
allowlist is in [fleet-service-capabilities.md](fleet-service-capabilities.md#agent-command-channel))
and applies the service's exec prefix.

With each heartbeat the agent also reports, per service, how it reaches it
(`local`, `container`, `ssh`), whether it can place config files there (not
over ssh), and which actions have their tools present, probed through the exec
prefix every few minutes. robin-admin shows an action only where that report
includes it; see [what works in each setup](fleet-service-capabilities.md#what-works-in-each-setup).

Each poll confirms the commands the previous poll returned. If a response is
lost in transit (the connection dropped just after robin-admin handed a command
over), robin-admin re-sends the unconfirmed command on the next poll, and the
agent skips any command id it has already run.

The command queue is stored in PostgreSQL (`fleet_agent_commands`), so
agent-backed controls work across API replicas that share the same database and
queued commands survive robin-admin process restarts until they expire.
PostgreSQL is the durability boundary: if robin-admin cannot reach the database,
commands cannot be queued or completed. The server waits about 20 seconds for a
result, while the agent gives each local command about 15 seconds and caps posted
output at 4 MiB. If a result is lost after the agent already ran the command,
robin-admin expires the command at its timeout; verify service state before
retrying non-idempotent actions.

## Per-service co-location requirements

Choose direct or agent-backed collection per supported responsibility; not every
service supports every operation. Start direct where the required endpoint is
reachable, and use an agent for local tools or otherwise unreachable sources.
Per-type collector settings are in the
[co-location guide](agent-co-location.md#collector-configuration).

| Service | Agent needs | Typical mode |
|---|---|---|
| Postfix | `postqueue`/`postsuper`/`postcat` (metrics, queue control); `postconf -e`, `postfix check`/`postfix reload` + write `/etc/postfix` (config); its log (message counters) | agent; a postfix_exporter gives queue depth only |
| Dovecot | `doveadm` (metrics, sessions, users/quota, reload); write `/etc/dovecot/conf.d` | agent; OpenMetrics gives metrics only |
| Cyrus IMAP | readable stats report and Cyrus tools for metrics, sessions, quota, and mailbox lookup; readable logs | agent; no managed configuration, reload, or disconnect |
| Rspamd | reach the controller (metrics/logs); `rspamadm` + write `/etc/rspamd/local.d` (config) | direct metrics/logs, agent config — or all direct |
| ClamAV | reach `clamd` (metrics); read the log file (logs) | direct metrics, agent logs if the log is root-owned |
| Redis / Postgres / MariaDB | admin DSN (direct) or, agent-side, RESP `INFO` / `psql` / `mariadb` | direct where reachable; agent for remote or loopback-only services |
| Robin | OpenMetrics endpoint (HTTP) | direct; agent only if unreachable |

## Common topologies

- **All-in-one mail host** (Postfix + Dovecot + Rspamd + ClamAV co-located): one
  agent via systemd manages config + metrics + logs + commands for Postfix and Dovecot;
  Redis/Postgres stay direct.
- **Dedicated mailbox hosts** (Dovecot, possibly a director): an agent per host.
- **Scanner pool** (many Rspamd/ClamAV): an agent per node, grouped by role in
  robin-admin.
- **Managed databases** (RDS-style Postgres/Redis): no agent — direct mode with
  an admin DSN.

## Cyrus IMAP collection

Cyrus IMAP 3.6+ requires agent-backed collection. Follow the
[Cyrus collector setup](agent-co-location.md#cyrus-imap-collection) for required
tools, stats configuration, supported actions, and log overrides.
