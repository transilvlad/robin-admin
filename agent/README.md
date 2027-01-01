# Robin Agent

![Robin Agent — Server metrics, logs and control](../doc/splash-agent.svg)

Robin Agent connects a server or container to [Robin Admin](../README.md). It opens an outbound connection, so a host behind a firewall can report service metrics, send new log lines and receive approved commands without exposing an inbound agent port.

For example, an operator can check Cyrus IMAP sessions, look up a mailbox and inspect its quota from Fleet. Admin renders configuration for supported services and parses command output. Agent writes approved files and runs allowlisted operations with the permissions granted on that host.

## Deployment

Follow the [Robin Agent guide](../doc/agent.md) to register the agent, enrol it with a one-time token or provision a credential, and assign services. Run one binary per host or container, or follow the [co-location guide](../doc/agent-co-location.md) to share one agent across services. Source builds require Go 1.27.

## Configuration (environment)

| Variable | Required | Description |
|---|---|---|
| `ROBIN_ADMIN_URL` | yes | Base URL of Robin Admin, e.g. `http://admin-backend:3001` or `https://admin.example.com`. |
| `ROBIN_AGENT_ID` | first run | Agent ID from Robin Admin (Add agent). |
| `ROBIN_ENROLLMENT_TOKEN` | first run | One-time enrolment token from Robin Admin. After enrolment, the long-lived credential is stored in the state file. |
| `ROBIN_AGENT_STATE` | no | State file path (default `/var/lib/robin-agent/state.json`). Persist this to survive restarts without re-enrolling. |
| `ROBIN_AGENT_PROBE` | no | Comma list of `type=host:port` to TCP-probe for discovery, e.g. `postfix=postfix:25,dovecot=dovecot:143,rspamd=spam-backend:11334`. |
| `ROBIN_AGENT_MANAGED_ROOT` | no | Prefix under which rendered config files are written (default `/`). Point it at a staging dir to preview without touching real config. |
| `ROBIN_AGENT_APPLY_ONLY` | no | `1`/`true` to deliver config files but skip postconf/validate/reload (a separate mechanism reloads the service, or for dev). |
| `ROBIN_AGENT_APPLY_SERVICES` | no | Comma-separated service IDs applied in full even with `ROBIN_AGENT_APPLY_ONLY` on. |
| `ROBIN_AGENT_<TYPE>_LOG_{UNIT,FILE,DIR,GLOB,CONTAINER,FILTER}` | no | Override where a type's log is followed. `CONTAINER` follows a container's console output via `docker logs` (for services that log to stdout). |
| `ROBIN_AGENT_LOG_<SERVICE_ID>_{UNIT,FILE,DIR,GLOB,CONTAINER,FILTER}` | no | The same, for one service; takes precedence over the type-level setting. `<SERVICE_ID>` is the service id upper-cased with other characters as `_` (`mx-2` → `ROBIN_AGENT_LOG_MX_2_FILE`). Use it when one agent runs several services of a type. |
| `ROBIN_AGENT_EXEC_PREFIX` | no | Comma list of `serviceId=prefix` to prepend to a service's collect/validate/reload/command invocations, so the agent can reach a service that isn't a local host binary. Host package → no entry (`doveadm stats dump`); container → `suite-dovecot=docker exec suite-dovecot`; remote host → `mail1=ssh mail1`. Yields e.g. `docker exec suite-dovecot doveadm stats dump`. With a `docker exec`/`podman exec` prefix, config apply also copies rendered files into the container. List a service again to name a replica (`rspamd=docker exec suite-rspamd,rspamd=docker exec suite-rspamd-2`): config apply and reloads reach every replica, skipping a container that does not exist and running nothing in a stopped one; collectors and other commands use the first entry. |
| `ROBIN_AGENT_ROBIN_KEY_OWNER` | no | Who owns the DKIM keys the agent writes for Robin (`user[:group]` or `uid[:gid]`); `ROBIN_AGENT_ROBIN_KEY_OWNER_<SERVICE_ID>` sets one service's. By default the agent reads it from Robin's systemd unit (`User=`/`Group=` of the unit Robin's logs are read from, `robin`), or from the container's configured user; set it when neither tells. A container needs a numeric uid. Keys are mode `0600`. |
| `ROBIN_AGENT_POSTGRES_DSN` | no | Postgres DSN the metrics collector runs `psql` with. |
| `ROBIN_AGENT_MARIADB_DSN` | no | `mysql://` / `mariadb://` DSN for the MariaDB/MySQL collector; `ROBIN_AGENT_MARIADB_DSN_<SERVICE_ID>` sets one service's. Passwords use `MYSQL_PWD` (forwarded by name through `docker exec`). Only `socket` and `ssl` options are supported. `ssl=true`/`required` verify identity; `skip-verify` disables verification; `false` disables TLS. Without `socket`, connections use TCP. |
| `ROBIN_AGENT_MARIADB_CLIENT` | no | Client binary for the MariaDB collector (default `mariadb`, or `mysql` when only that is installed locally). Set `mysql` for a MySQL container. |
| `ROBIN_AGENT_INSECURE` | no | `1`/`true` to skip TLS verification (self-signed dev suites only). |

## Config apply

Assign services to the agent in Robin Admin (**Fleet → Agents → Services**). Each cycle the
agent lists its services, pulls each one's config manifest, and — when the manifest sha changes —
fetches the rendered text files and writes them to the service's config directory (per-type:
Dovecot `/etc/dovecot/conf.d`, Rspamd `/etc/rspamd/local.d`, Postfix `/etc/postfix`, …, under
`ROBIN_AGENT_MANAGED_ROOT`), then validates and reloads the service and reports status back.
Postfix has no include directive, so the agent first applies the `key = value` lines of each
managed `.cf` file with `postconf -e`. Robin Admin renders the config; the agent only writes +
reloads. For a service in another container (a `docker exec` exec prefix) the agent also copies
each file into the container, creating the config directory there if it is missing.

The agent reports `dovecot --version` with its Dovecot metrics, and Robin Admin renders Dovecot
config in that version's syntax (2.3 and 2.4 name some settings differently).

## Logs

The agent follows each owned service's log (container console, file, newest file in a dir, or
journald) and ships only the lines written since its previous push. The first push after start is
the recent tail with `reset: true`, so Robin Admin replaces its buffer and never double-counts
(Postfix message counters are derived from these lines).

## Commands

`commands.go` holds an outbound long-poll (`GET /api/fleet/agent/commands?actions=…`) that
advertises the actions the agent can run for the services it owns, runs each queued action, and
posts the output to `POST /api/fleet/agent/commands/:id/result`. Robin Admin sends only an action
name and arguments; the agent maps each to a fixed command and validates queue IDs and usernames:

| Action | Command |
|---|---|
| `postfix.queue.list` / `postfix.queue.show` | `postqueue -j` / `postcat -ehbq <id>` |
| `postfix.queue.hold` / `release` / `requeue` / `delete` | `postsuper -h` / `-H` / `-r` / `-d <id>…` |
| `postfix.queue.deliver` / `postfix.queue.flush` | `postqueue -i <id>` / `postqueue -f` |
| `postfix.reload` | `postfix check` + `postfix reload` |
| `dovecot.reload` | `doveconf -n` + `doveadm reload` |
| `dovecot.who` / `dovecot.kick` | `doveadm who -1` / `doveadm kick <user>` |
| `dovecot.quota` / `dovecot.user` | `doveadm -f tab quota get -u <user>` (or `-A`) / `doveadm user <user>` |

Command-channel limits:

- Robin Admin stores queued commands in PostgreSQL, so API replicas that share
  the same database can serve agent-backed controls and queued commands survive
  Robin Admin process restarts until they expire.
- PostgreSQL is the durability boundary. If Robin Admin cannot reach its
  database, commands cannot be queued or completed.
- A command is accepted only while the agent is polling and advertising that
  action.
- Delivery is retried until the agent acknowledges receipt; the agent skips
  duplicate command ids so a resent command is not run twice.
- If a result is lost after the agent already ran the command, Robin Admin
  expires the command at its timeout; verify service state before retrying
  non-idempotent actions.
- Robin Admin waits about 20 seconds for a result, and the agent gives each
  local command about 15 seconds.
- Output posted back to Robin Admin is capped at 4 MiB.

Once enrolled, the credential is cached in the state file; `ROBIN_ENROLLMENT_TOKEN`
is no longer needed and the agent resumes automatically on restart. It enrolls
again when `ROBIN_AGENT_ID` is not the agent it enrolled as, or when Robin Admin
rejects its credential and a new token is set, and keeps the credential it has
until Robin Admin accepts the new one.

Before it changes a service's config, the agent notes in the state file that the
apply is under way. If it is killed before the apply is over, it applies the wanted
config again in full when it starts, even when that is the config from before. It
restarts a container that may still run on the earlier config, and removes only
files it wrote: one that was there before and that it had not overwritten stays.

A config file is written beside its place and then moved over it, so a service
never reads half of one. A file that was there keeps its owner, group and mode,
and a symbolic link keeps pointing to the file replaced. Mount the folder, not
the single file, into a container that reads a config the agent writes on the
host: a file mounted alone stays the one from before.

The agent removes a withdrawn file from a container only where it knows it put the
file there. After the service's container and the agent's container were both
recreated, it cannot tell a file on a mounted config folder from one of the image,
and keeps it: check such a folder for files withdrawn in the meantime.

The state file is readable only by the agent's user (`0600`). Treat it, and any
backup of it, as a secret: it holds the agent's credential and, after a failed
apply whose previous config could not all be put back, the contents of those
files, private keys included, until a later apply puts them back.

`robin-agent health` exits with an error when the agent has not tried to send a
heartbeat for three minutes; the container image uses it as its health check.
Leave the check's command to the image: a Compose file that names it would also
give it to an image from before the command, whose agent took no notice of
arguments and so started once more at every check. The agent now exits with an
error when given arguments it does not know.

## Run

```bash
docker run -d --name robin-agent \
  -e ROBIN_ADMIN_URL=http://admin-backend:3001 \
  -e ROBIN_AGENT_ID=<id> \
  -e ROBIN_ENROLLMENT_TOKEN=<token> \
  -v robin-agent-state:/var/lib/robin-agent \
  robin-agent:dev
```

Or as a static binary via systemd on a bare host — set the same env in the unit.

## Build

```bash
docker build -t robin-agent:dev .
# or, with a local go toolchain:
CGO_ENABLED=0 go build -o robin-agent .
```

## Cyrus IMAP collection

Cyrus IMAP 3.6+ supports agent-backed metrics, sessions, quota, mailbox lookup,
and logs, but not managed configuration, reload, or disconnect operations.
Assign the registered `cyrus` service to an agent with the Cyrus tools on
`PATH`, or use `ROBIN_AGENT_EXEC_PREFIX` to run them in its container or host.
The agent probes for the tools before advertising these fixed actions:

| Action | Command |
| --- | --- |
| `cyrus.sessions` | `cyr_info proc` |
| `cyrus.quota` | `quota`, or `quota user/<user>` |
| `cyrus.user` | `mbpath -u -- <user>` |

Mailbox user arguments are validated and passed as separate command arguments.
The metrics collectors read `/var/lib/cyrus/config/stats/report.txt`, run
`cyr_info proc`, and report `master -V`. Set `prometheus_enabled: yes` in
`imapd.conf` and enable `promstatsd` in the `DAEMON` section of
`cyrus.conf`. The primary report must be readable. Missing optional process/version tools or
nonzero command exits do not discard a valid report; collection timeouts and
output-limit failures still report a collection failure.

The default log source is the `cyrus-imapd` journal unit or
`/var/log/mail.log`, filtered by `cyrus/` syslog tags. Set
`ROBIN_AGENT_CYRUS_LOG_FILE=/var/log/cyrus.log` for a dedicated file; an
explicit file override removes the shared syslog filter. A mounted log can use
another path, such as `/logs/cyrus/cyrus.log`. Log paths are resolved on the
agent, independently of the command exec prefix. For logs read by Robin Admin
itself, the equivalent override is `CYRUS_LOG_FILE`.

## Host security collection budgets

`ROBIN_AGENT_HOST_SECURITY_TIMEOUT_SCALE` accepts an integer from 1 to 10
(default 1). It multiplies host-security command deadlines and the overall
snapshot deadline together. Parent cancellation still applies. Use it when a
small shared VM needs more wall time for systemd or package inventory; collection
continues at `ROBIN_AGENT_HOST_SECURITY_INTERVAL` rather than running continuously.

The systemd memory limit also covers child commands. For example, an APT
simulation can exceed 100 MiB, even when the agent itself uses much less.
Set enough cgroup headroom for the measured package scan, while keeping CPU
and memory bounded. Missing data remains unavailable; the agent does not mark
failed collection as complete.

Firewall inventory combines IPv4 and IPv6 nftables input base chains. An
accept policy in one base chain does not override another chain's drop policy.
If address-family coverage is missing or their effective default policies differ,
the inventory remains partial/unknown.
