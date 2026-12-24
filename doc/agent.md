# Robin Agent

![Robin Agent — Server metrics, logs and control](splash-agent.svg)

Robin Agent (`robin-agent`) connects server hosts and their services to Robin
Admin. It collects metrics and logs, applies managed configuration, and runs
supported operational commands. It is separate from [Robin Beacon](beacon.md),
which runs on users' computers to keep their public network addresses known to
Fleet host security.

The agent is a single Go binary deployed per host or container. It initiates
outbound connections to Robin Admin, so it works behind NAT and firewalls
without exposing an inbound agent port. Service collectors may still need local
tools, sockets, credentials, or access to service files.

## Install and enroll

Open **Fleet -> Agents** in Robin Admin and create an agent named for its host.
Copy the generated systemd, Docker, Compose, or manual enrollment command and
run it on that host. The short-lived, single-use enrollment token is exchanged
for a long-lived credential stored in the agent's state directory. Persist that
directory so restarts do not require enrollment again, and protect it as a
secret.

The [deployment guide](agent-deployment.md) covers release binaries, container
images, installation methods, internal mirrors, environment variables, and
command-channel behavior. Automated fleets can instead use a
[pre-provisioned credential](agent-co-location.md#provisioning-enrollment-vs-a-pre-set-credential).

Enrollment does not assign services. In **Fleet -> Agents -> Services**, choose
the registered services and responsibilities the agent should handle.

## Choose what the agent handles

Use direct collection when Robin Admin can reach a service's supported endpoint.
An agent is useful for remote or loopback-only services, local logs, and host
tools such as Postfix's `postqueue` and Dovecot's `doveadm`. Cyrus IMAP metrics
and operational lookups require an agent.

A service has three independently assignable responsibilities:

| Responsibility | What the agent does |
|---|---|
| Metrics | Runs the service collector and sends raw output for Robin Admin to parse. |
| Configuration | Writes files rendered by Robin Admin, then validates and reloads where supported. |
| Logs | Follows the configured log source and sends entries through its masking, filtering, multiline, and rate-limit pipeline. |

A **Full agent** assignment owns all three responsibilities; **Config only**
and **Logs only** assignments move just that responsibility to an agent.
Support depends on the service type and available tools: an assignment does
not add operations a service does not support. See the
[co-location guide](agent-co-location.md) for assignments, collector settings,
container access, and worked deployment examples, and
[Fleet service capabilities](fleet-service-capabilities.md#what-works-in-each-setup)
for the supported operations in each setup.

Robin Admin keeps configuration rendering and service-output parsing. The
agent is a thin executor, not an independent configuration authority or a
general-purpose remote shell. Operational requests use an allowlist of fixed
actions and validated arguments.

## Permissions and state

Give the agent only the access its responsibilities require. Reading logs may
need journal membership or a read-only mount; applying configuration and
running service tools may require elevated privileges. The systemd installer
runs the agent as root by default. Access to a Docker socket is
host-root-equivalent and should be limited to trusted deployments.

Persist the state directory, including log cursors, pending batches, and their
separate encryption key. See [log retention and recovery](logs.md#source-retention-and-agent-recovery)
for recovery limits. Use HTTPS with certificate verification for remote
connections; disabling verification is for development only.

Optional Linux inventory, authentication counters, and security events are
documented in [Host security telemetry](host-security.md). These are host-side
observations, distinct from Beacon's user-device address reporting. The
optional [SSH gate](host-security.md#enable-the-gate) needs `CAP_NET_ADMIN`.

## Troubleshooting

- **Agent does not appear online:** check its process logs, Robin Admin URL,
  outbound connectivity, and TLS trust. Generate a new enrollment token if the
  original expired before first use.
- **A service has no data:** check its responsibility assignments, collector
  settings, and the agent's access to tools, sockets, and log files.
- **Configuration is written but not active:** check validation and reload
  results, writable mounts, and whether `ROBIN_AGENT_APPLY_ONLY` is enabled
  without the service in `ROBIN_AGENT_APPLY_SERVICES`.
- **An operation is unavailable:** check the agent's reported capabilities and
  the [per-service requirements](agent-deployment.md#per-service-co-location-requirements).
  Tools must be available through the configured execution prefix.
- **A command times out:** inspect the actual service state before retrying a
  non-idempotent action; a missing result does not prove the command did not run.
  See the [command-channel limits](agent-deployment.md#command-channel).

## Detailed guides

- [Deployment](agent-deployment.md): install, enroll, configure the environment,
  and understand command delivery.
- [Co-location and collectors](agent-co-location.md): assign responsibilities,
  run alongside services, and configure service-specific collection.
- [Source and development reference](../agent/README.md): build the agent and
  work with its implementation.
