# Robin Admin

![Robin Admin — Mail operations and monitoring](doc/splash.svg)

Robin Admin brings mailboxes, queues, monitoring and delivery reports into one self-hosted console. When mail slows down, start with the affected service in Fleet, compare queue growth with historical metrics, then search the logs for the delivery error. Set up a delivery check and an alert to catch a recurrence.

For new production installations, pair Robin MTA with Cyrus IMAP. Admin can also run independently and manage existing Postfix and Dovecot installations. [Robin Agent](agent/README.md) connects managed hosts. [Robin Beacon](beacon/README.md) brings approvals and alerts to operators’ desktops.

## What it covers

- **Mailboxes** — users, aliases, and auto aliases
- **Fleet operations** — service registry, health checks, aggregated metrics, and
  per-service views for Robin, Rspamd, ClamAV, Dovecot, Cyrus IMAP, Postfix, Redis, and PostgreSQL
- **Robin MTA** — queue control, delivery tests, metrics, JSON5 configuration, and logs
- **Rspamd** — managed configuration, structured rules, DKIM key lifecycle, scan
  lab, classifier experiments, training corpus, metrics, and logs
- **ClamAV** — scan lab, bounded configuration, metrics, and logs
- **Postfix** — queue browser (view, hold/release, requeue, delete, deliver, flush), message-flow counters, bounded configuration, metrics, and logs via Robin Agent
- **Cyrus IMAP** — agent-backed authentication and IMAP/LMTP metrics, sessions, mailbox lookup, quota, and logs. Configuration stays on the host
- **Dovecot** — live sessions with disconnect, mailbox lookup and quota, bounded configuration, metrics, and logs via Robin Agent
- **Redis and PostgreSQL** — native metrics, bounded live configuration, operational controls, and conditional logs
- **Reporting intelligence** — overview, sending sources, domain conformance, and a record-level explorer
- **Raw evidence workspaces** — DMARC, TLS-RPT, and forensic report drill-down
- **Optional modules** — bring additional tools into the console with shared sign-in, navigation and runtime health checks
- **Administration** — administrators, API keys, security policy, integrations,
  reporting and ingestion settings, and activity history
- **Security controls** — brute-force protection, CSRF, IP allowlists, CORS origins, scoped API keys, and authenticated report ingestion
- **Robin Agent** — optional server-side companion for service metrics, configuration, logs, and operational commands ([setup and operation](doc/agent.md))
- **Robin Beacon** — optional per-user desktop client for known addresses, sign-in approvals and service alerts ([setup and operation](doc/beacon.md))

## Architecture

```mermaid
flowchart LR
  Bots["Report bots<br/>DMARC / TLS-RPT / Forensic"] --> API["Robin Admin API"]
  Services["Robin / Rspamd / ClamAV / Dovecot / Cyrus IMAP<br/>Postfix / Redis / PostgreSQL"] --> API
  API -. optional sync .-> Catalogue["External module catalogue"]
  API -. approved jobs .-> Installer["Local host installer"]
  Agent["Robin Agent"] --> API
  API --> Metrics["VictoriaMetrics"]
  API --> Logs["VictoriaLogs"]
  API --> DB["PostgreSQL"]
  Modules["Federated module runtime"] -. hosted when reachable .-> UI
  DB --> Raw["Raw report tables<br/>dmarc_* / tlsrpt_* / forensic_reports"]
  Raw --> Aggregate["Timeframe-scoped reporting aggregate"]
  Aggregate --> UI["React UI<br/>operations / fleet / reporting"]
  API --> UI
```

## Navigation model

- **Dashboard** — fleet-first landing page with throughput, protection pressure, attention, and capacity
- **Mailboxes** — mailbox administration
- **Fleet**
  - Services and Metrics
  - Robin: queue, delivery test, metrics, config, and logs
  - Rspamd: scan, training, DKIM keys, rules, metrics, config, and logs
  - ClamAV: scan, metrics, config, and logs
  - Dovecot: metrics (sessions, quota), config, and logs
  - Cyrus IMAP: metrics (sessions, quota, mailbox lookup) and logs
  - Postfix: queue, metrics, config, and logs
  - Redis and PostgreSQL: metrics, config, operational controls, and logs when available
- **Monitoring** — external checks, status-page management, and email-delivery monitoring
- **Telemetry** — host and service metrics pushed by Vector into VictoriaMetrics, with dashboards built and edited in the UI and PromQL Explore
- **Logs** — searchable service history from Fleet agents and external sources
- **Reports**
  - Intelligence: Overview, Sources, Domains, Explorer
  - Raw evidence: DMARC Raw, TLSRPT Raw, Forensic Raw
- **Modules** — catalogue sync, installation and runtime status
- **Administration** — access, security, integrations, reporting, and activity log

Navigation is feature- and role-aware. Unavailable integrations and
unauthorized administrative actions are hidden.

## Quick start

The full Robin Suite already includes Robin Admin. If you use that deployment, start with [first-time setup](#first-time-setup). For an independent installation, see [Docker](#docker). The following prerequisites apply to development from source.

### Prerequisites

- Node.js 22.23.4+, 24.22.1+ or 26.12.1+ (supported release lines)
- PostgreSQL (a dedicated Robin Admin database is supported)
- Robin MTA is optional. MTA-specific controls remain unavailable until it is configured

### Development

The development server connects to PostgreSQL on `localhost:5432` with user,
password and database `robin` unless the `DB_*` variables say otherwise, and
needs an encryption key for the secrets it stores (32 or more characters). For an isolated development database, run the following command.

```bash
docker run -d --name robin-admin-dev-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=robin -e POSTGRES_PASSWORD=robin -e POSTGRES_DB=robin postgres:16
```

For a fresh installation, clone the repository and generate the encryption key once. Store it securely.

```bash
git clone https://github.com/transilvlad/robin-admin.git
cd robin-admin
npm run install:all
export ROBIN_ADMIN_ENCRYPTION_KEY="$(openssl rand -hex 32)"
npm run dev
```

Keep the same key between runs. Secrets stored with one key cannot be read with
another. Every setting is described in the
[configuration reference](doc/configuration.md).

- Frontend: `http://localhost:5173`
- Backend API: `http://localhost:3000`

The frontend uses Tailwind CSS 4 through its Vite plugin. Theme tokens, shared
controls and class-based dark mode live in `client/src/styles/globals.css`;
source detection is restricted to the client directory. `npm run build:client`
also checks the compiled stylesheet for theme, responsive and control rules.
Supported browsers are Chrome/Edge 111+, Firefox 128+ and Safari 16.4+.
Hosted modules keep their own styles isolated inside Shadow DOM.

### First-time setup

On first boot, the server writes a setup ID to a local `0600` server file
while setup is pending, and also logs where the file was written:

```text
[SETUP] Setup ID file: /tmp/robin-admin-setup-id
```

Root can retrieve it with `cat /tmp/robin-admin-setup-id`, or in the bundled
Compose deployment with `docker exec suite-admin cat /tmp/robin-admin-setup-id`.
Set `SETUP_ID_FILE` to use a different server-local path.

Open the UI, complete the setup wizard, then log in. Browser authentication is **session-cookie based** (`express-session` with PostgreSQL storage). Automations should use scoped API keys created in **Administration → Access**.

After first login, review **Administration → Security / Integrations / Reporting** for:

- Login lockout and session lifetime policy
- CSRF protection
- Global and ingestion CIDR allowlists
- CORS origins
- API keys for automations
- Report ingestion CIDRs and shared secret under **Reporting**
- Reports integration enablement and optional DNS posture checks
- Fleet, Monitoring, Telemetry, Logs and Modules capability switches under **Administration → Integrations → Capabilities**
- [Module configuration](doc/configuration.md#modules) if you plan to add integrations
- Shared avatar defaults and the Robin config-store table under **Administration → Integrations**

Rspamd connectivity, credentials, and managed paths are configured per service
under **Fleet → Services**. For a container deployment, mount the service's
configuration and state into `suite-admin`:

```yaml
services:
  suite-admin:
    volumes:
      - /host/path/to/rspamd/local.d:/mnt/rspamd/local.d
      - /host/path/to/rspamd/store:/mnt/rspamd/store
```

The suite overlay (`docker-compose.suite.yaml`) defaults the configuration path to
the sibling Robin suite and the store to the suite's `suite-rspamd-store` volume.
Override them with `RSPAMD_CONFIG_MOUNT` and `RSPAMD_STORE_MOUNT`. Rspamd remains
an independent fleet service; it does not depend on Robin being enabled.

### Docker

Robin Admin runs as a Compose stack that follows the Robin suite conventions:
every container is named `suite-<component>` and other services are reached by
role alias (`postgres-backend`, `mta-backend`, `metrics-backend`, ...), never
by container name.

| Container | Role alias | Purpose |
|-----------|------------|---------|
| `suite-admin-gateway` | `admin-gateway` | HTTPS entrypoint (Caddy); routes `/api`, `/health`, `/modules` to the server and everything else to the UI |
| `suite-admin` | `admin-backend` | API server |
| `suite-admin-ui` | `admin-frontend` | Static UI |
| `suite-admin-postgres` | `postgres-backend` (private) | Robin Admin's database (standalone stack) |
| `suite-victoriametrics` | `metrics-backend` (private) | Bundled telemetry store |
| `suite-victorialogs` | `logs-backend` (private) | Bundled log store |
| `suite-admin-installer` | `installer-backend` (private) | Module installer (profile `installer`) |
| `suite-admin-agent` | none | Co-located agent for the suite's containers (suite overlay) |

Layouts are Compose files combined with the base `docker-compose.yaml`:

| Layout | Command | Use |
|--------|---------|-----|
| Standalone | `docker compose up -d` | Robin Admin alone, with its own database |
| Existing network without Admin | `docker compose -f docker-compose.yaml -f docker-compose.suite.yaml up -d` | Joins an existing `suite` network with a suite database and co-located agent |
| Host-networked | `docker compose -f docker-compose.yaml -f docker-compose.host.yaml up -d` | A mail host whose services listen on loopback, behind the host's own reverse proxy |
| Development | add `-f docker-compose.dev.yaml` to any layout | Builds from source; optional `telemetry-dev`, `agent-dev` and `postfix-dev` profiles |
| Local-source suite | `docker compose -f docker-compose.yaml -f docker-compose.suite-source.yaml up -d --build` | Development only: the suite layout built from this checkout; see [co-located agents](doc/agent-co-location.md) |

The base file and the suite and host overlays use published images pinned by `ROBIN_ADMIN_VERSION`. The development and
local-source files build from source and are intended for development.

For a fresh standalone deployment, edit the environment file before starting Compose.

```bash
cp .env.example .env
# Choose the reviewed release in ROBIN_ADMIN_VERSION.
# Set SESSION_SECRET, ROBIN_ADMIN_ENCRYPTION_KEY, DB_PASSWORD and
# ROBIN_ADMIN_PUBLIC_URL (and the suite overlay's settings when using it).
docker compose up -d
docker exec suite-admin cat /tmp/robin-admin-setup-id
```

Default HTTPS entrypoint: `https://localhost:3443` (`ADMIN_HTTPS_PORT`).

**Upgrading from 1.8.0 or older with IP allowlists:** they now check the real
client address instead of the gateway's. Add your clients' ranges first, or
nobody can sign in; see
[the upgrade steps](doc/authentication.md#upgrading-allowlists-now-see-the-real-client).

The bundled suite includes the base Admin stack and the suite overlay. Start optional modules after Admin is ready. Set `SUITE_LOG_MOUNT` to the absolute path of the host’s suite log directory. Set `ROBIN_LOG_MOUNT` only if the MTA stores logs elsewhere. Relative paths in remote Compose includes resolve inside the downloaded project. See [co-located agents](doc/agent-co-location.md#worked-reference-the-bundled-suite).

### Monitoring, telemetry and logs

- Configure [monitoring](doc/monitoring.md) for availability and delivery checks. Choose where to send [alerts](doc/alerting.md).
- Enable [Telemetry](doc/telemetry.md), authorise a collector with a scoped ingest credential and verify that samples arrive in VictoriaMetrics before building dashboards.
- Enable [Logs](doc/logs.md) and connect Fleet agents or external log sources for searchable history in VictoriaLogs. Fleet also shows the recent log tail for configured services.

The production server rejects missing or default secrets.

### Standalone path-prefix deployment

Robin Admin can be hosted independently of Robin MTA and optional module services at a path such
as `https://admin.example.com/admin`. It needs a dedicated PostgreSQL
database and persistent database volume, not another service's database. The
one UI image serves any prefix: set `BASE_PATH=/admin/` at runtime. See
[Standalone deployment](doc/standalone-deployment.md) for the environment
variables and Caddy `handle_path` rules.

### Optional module services

Add a module when you want its tools available in the Admin sidebar. For
example, Robin Tools lets an operator inspect message headers and check DNS
records using their existing Admin session.

Enable **Modules** under **Administration → Integrations → Capabilities**.
You can register an existing deployment or use the optional host installer
to deploy an approved version. **Modules** shows each installation’s status.
An active module appears in the sidebar when its backend is reachable.

See [module setup](doc/module-protocol.md#module-setup) for configuration,
[external requests and privacy](doc/module-protocol.md#external-requests-and-privacy)
for data sent during setup and renewal, and [runtime checks](doc/module-protocol.md#runtime-checks)
for troubleshooting.

## Reporting model

Robin Admin provides two views of imported reports.

1. **Raw evidence** for RFC-level inspection of imported DMARC, TLS-RPT, and AFRF/forensic reports.
2. **Reporting intelligence** for operator workflows such as posture review, incident triage, sender inventory, TLS posture, and remediation.

The raw-report pages support persistent filters, server-side sorting, and
evidence modals. The intelligence pages focus on actionable issues and current
posture. Reports navigation and workspaces can be hidden under
**Administration → Integrations → Capabilities** without deleting stored reports or changing
report-ingestion authentication. See [Reports](doc/reports.md).

## Database schema

Robin Admin manages its PostgreSQL schema at startup. The server
runs the authoritative `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT
EXISTS` definitions in `server/src/db/schema.ts` on every boot, so a fresh
database is provisioned automatically. Populated databases keep their data.

## Documentation map

- [Documentation index](doc/README.md)
- [Getting started](doc/getting-started.md)
- [Dashboard](doc/dashboard.md)
- [Mailboxes](doc/mailboxes.md)
- [Authentication and security](doc/authentication.md)
- [Reports](doc/reports.md)
- [API reference](doc/api.md)
- [Fleet](doc/fleet.md)
- [Fleet service capabilities](doc/fleet-service-capabilities.md)
- [Monitoring](doc/monitoring.md)
- [Alerting](doc/alerting.md)
- [Telemetry](doc/telemetry.md)
- [Logs](doc/logs.md)
- [Robin](doc/robin.md)
- [Administration](doc/management.md)
- [Optional modules and installation](doc/module-protocol.md#module-setup)
- [Module protocol](doc/module-protocol.md)
- [Robin Agent companion app](doc/agent.md)
- [Agent deployment guide](doc/agent-deployment.md)
- [Agent co-location guide](doc/agent-co-location.md)
- [Robin Beacon desktop client](doc/beacon.md)
- [Host module installer](installer/README.md)
- [Standalone path-prefix deployment](doc/standalone-deployment.md)

## Scripts

```bash
# App
npm run dev
npm run build
npm test

# Server only
npm run test:server

# Client only
npm run test:client
```

## Release validation

For release artifact validation, manually run the **Release** workflow on the
selected branch. It runs CI, verifies package versions, and uploads archives and
checksums without creating a GitHub Release or publishing images. Pushing a
matching `v*` tag remains the explicit publication action.

Client assets compile on Buildx's native `BUILDPLATFORM`; only the nginx runtime
targets `linux/amd64` and `linux/arm64`. CI checks this boundary and requires every
image, Robin Agent and Beacon to be built, scanned and published before the release. Run
`node .github/scripts/check-release-build.mjs` locally to check these contracts.
A successful native, SHA-tagged production build does not validate the
multi-architecture release path, and fixing `main` does not change an existing tag.

Image workflows refresh the `runtime` stage's OS packages on every build while
retaining dependency and compilation caches. For a local security refresh, use
`docker buildx build --no-cache-filter runtime --load -t robin-admin-client ./client`
(replace `client` with `server` for the API). Inspect the image scan result before
deploying its immutable digest; a successful application build is not a passed
runtime security scan.

## Security

- Admin passwords are hashed with bcrypt
- Sessions are persisted server-side in PostgreSQL
- Browser writes use CSRF tokens
- Login attempts are persisted and can trigger account/IP lockouts
- Automations use scoped, hashed, revocable API keys
- API keys can expire and can be restricted by CIDR
- Report ingestion requires a `reports:ingest` API key or shared ingestion secret from every source by default; trusted producer CIDRs (for example, co-located local/container networks) can be added explicitly under **Administration → Reporting**
- Global and ingestion-specific IP restrictions are configurable
- Rspamd integration is enabled independently from Robin when its controller is reachable and its mounts are readable
- Production CORS should use explicit allowed origins
- Admin actions are audited

## License

Apache 2.0. See [LICENSE](LICENSE).

- [Contributing](contributing.md)
- [Code of conduct](code_of_conduct.md)
