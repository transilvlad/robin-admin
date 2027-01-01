# API reference

Robin Admin exposes a REST API under:

```text
https://localhost:3443/api
```

## Authentication model

Browser users authenticate with a **server-side session cookie**. Automations should use scoped API keys.

```mermaid
sequenceDiagram
  participant Browser
  participant API as Robin Admin API
  participant DB as PostgreSQL session store

  Browser->>API: POST /api/auth/login
  API->>DB: persist session
  API-->>Browser: 200 + Set-Cookie: robin.admin.sid
  Browser->>API: GET /api/auth/me
  API->>DB: load session
  API-->>Browser: current user
```

Key endpoints:

| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/login` | Sign in and establish session; returns 202 with `approval.number` when the sign-in needs approval in Robin Beacon |
| GET | `/auth/login/approval` | Wait up to `wait` seconds (at most 25) for that approval; returns 202 while pending, then signs in like `/auth/login` |
| POST | `/auth/logout` | Destroy current session |
| GET | `/auth/me` | Return current authenticated admin |
| GET | `/auth/csrf` | Return the current session CSRF token |
| GET | `/setup/status` | Check whether first-time setup is required |
| POST | `/setup` | Create the first admin account |

Health checks are outside the `/api` prefix:

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health/live` | Process liveness |
| GET | `/health/ready` | PostgreSQL-backed readiness |

### Browser write requests

Cookie-authenticated `POST`, `PUT`, `PATCH`, and `DELETE` requests require:

```text
X-CSRF-Token: <token>
```

The token is returned by `POST /auth/login` and can be refreshed with `GET /auth/csrf`.

### Robin Beacon device authentication

Beacon enrollment uses a browser session and CSRF-protected approval, followed
by a one-time PKCE code exchange. The resulting device token is accepted only
by Beacon device endpoints, not general API routes. Message schemas live in
[`contracts/beacon-v1`](../contracts/beacon-v1/).

| Method | Path | Authentication and purpose |
|--------|------|----------------------------|
| POST | `/beacon/authorize` | Browser session and CSRF; approve a loopback callback. While sign-in approval is on, returns 202 with `approval` until an existing device approves; repeat with `approvalId` |
| GET | `/beacon/authorize/approvals/:id` | Browser session; wait up to `wait` seconds (at most 25) for a new device's approval |
| POST | `/beacon/token` | Exchange a one-time code and PKCE verifier |
| POST | `/beacon/heartbeat` | Device token; register the server-observed address and renew its lease |
| GET | `/beacon/status` | Device token; read the device and its leases |
| GET | `/beacon/events` | Device token; wait up to `wait` seconds (at most 25) for new alerts after `alertsAfter` or a change to pending approvals |
| POST | `/beacon/approvals/:id` | Device token; answer a sign-in approval (`approve` with `number`, `deny`, or `report`) |
| DELETE | `/beacon/session` | Device token; revoke the device and expire its addresses |
| GET | `/profile/beacon-devices` | Browser session; list the user's devices |
| DELETE | `/profile/beacon-devices/:id` | Browser session; revoke the user's device |
| GET | `/security/beacon-devices` | Admin session or API key with `security:read`; list all devices |
| DELETE | `/security/beacon-devices/:id` | Admin session or API key with `security:manage`; revoke a device |

### SSH access grants

See [SSH access](host-security.md#ssh-access). Grant and host endpoints are
administrator-only.

| Method | Path | Authentication and purpose |
|--------|------|----------------------------|
| GET | `/security/ssh-access/grants` | `security:read`; list current grants (`agentId` optional) |
| POST | `/security/ssh-access/grants` | `security:manage`; grant a user (`adminId`) or `networks`, scoped by `agentId`, `hostLabels` or neither |
| DELETE | `/security/ssh-access/grants/:id` | `security:manage`; remove a grant |
| GET | `/security/ssh-access/hosts/:agentId` | `security:read`; the host's gate state, admitted networks and refused logins |
| GET | `/profile/ssh-access` | Browser session; your grants and admitted addresses |
| POST | `/profile/ssh-access/own-addresses` | Browser session; admit your current address for `minutes` (5–480) |
| DELETE | `/profile/ssh-access/own-addresses/:id` | Browser session; remove an admitted address |
| PATCH | `/fleet/agents/:agentId` | Admin; replace the agent's `labels` |

### Sign-in approvals

An app with an API key can ask a Robin Admin user to approve a sign-in in
[Robin Beacon](beacon.md#sign-in-approvals). The key needs the
`approvals:request` scope; `*` and other wildcards don't include it.

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/approvals` | Ask `user` (email or uid) to approve a sign-in from `ip`, with an optional `context` label (up to 120 characters) |
| GET | `/approvals/:id` | Read the status, waiting up to `wait` seconds (at most 25) while it is `pending` |

`POST /approvals` returns `id`, `status`, `number` and `expiresAt`. Show
`number`, a six-digit number, on your sign-in page (for example as `482 913`);
the user types it in Beacon, which is never told the number. The
status is `pending`, then `approved`, `denied` (including a wrong number),
`reported` ("This wasn't me") or `expired` after 2 minutes. Beacon shows the
API key's name as the app's name.

Unknown, disabled and out-of-scope users, and users without a recently seen
Beacon that can show approvals, all get the same `422` error; fall back to your
own second factor. Each key has at most 3 pending requests per user, and after
3 denials, reports or unanswered requests in 15 minutes the key's requests to
that user are paused (`429`). A report raises the **Sign-in approval reported** alert.

Two options are set when the key is created: `approvalSkipKnownAddress`
approves at once when `ip` is in one of the user's current Beacon addresses
(an IPv6 address covers its whole prefix; off by default, because it lets the
key test where the user is), and
`approvalUsers` limits the key to the listed user emails.

### Automation authentication

API keys use:

```text
Authorization: Bearer <api-key>
```

Keys are managed from **Administration -> Access** or the admin-only API-key endpoints. Keys are scoped and still have a role ceiling.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api-keys` | List API key metadata; `ownerless` marks a usable key without a recorded creator, `limitedToRole` one held to the role of a creator who is no longer an admin |
| POST | `/api-keys` | Create an API key and return the one-time plaintext secret; made with an API key, it cannot have [more rights than that key](authentication.md#automation-api-keys) |
| POST | `/api-keys/:id/revoke` | Revoke an API key |
| DELETE | `/api-keys/:id` | Delete an API key record |
| GET | `/security/ip-jail` | List IP jail entries (`includeInactive=true` optional) |
| POST | `/security/ip-jail` | Create IP/CIDR jail entry |
| PUT | `/security/ip-jail/:id` | Update jail expiry (`expiresAt`, nullable for infinite) |
| POST | `/security/ip-jail/:id/lift` | Lift an active jail entry |

Example create request:

```json
{
  "name": "metrics exporter",
  "role": "viewer",
  "scopes": ["metrics:read"],
  "allowedCidrs": "198.51.100.10/32",
  "expiresAt": "2026-12-31"
}
```

Keys with the `approvals:request` scope also accept `approvalSkipKnownAddress`
and `approvalUsers` (see [Sign-in approvals](#sign-in-approvals)).

Example response includes `data.plainText` once. Store it immediately; it cannot be recovered later.

Common scopes:

| Scope | Use |
|-------|-----|
| `users:read`, `users:write` | Mail user API; `users:read` also reads domain/sender policy |
| `aliases:read`, `aliases:write` | Alias API |
| `queue:read`, `queue:write` | Queue API |
| `mail:send` | Send email API |
| `fleet:read`, `fleet:write` | Fleet services API |
| `metrics:read` | Metrics and dashboard reads |
| `reporting:read`, `reporting:write` | Reporting intelligence API |
| `reports:read`, `reports:ingest` | Raw report reads and ingestion |
| `telemetry:read`, `telemetry:write`, `telemetry:manage` | Telemetry reads, metric ingestion, and dashboard, alert rule and alert issue changes ([Telemetry](telemetry.md)) |
| `audit:read` | Audit log reads |
| `dkim:read-key` | Robin reading a domain's active DKIM private key ([DKIM signing key for Robin](#dkim-signing-key-for-robin)); give a key this scope alone |
| `approvals:request` | [Sign-in approvals](#sign-in-approvals); never granted by wildcards |
| `admin:*` | Admin-only settings, admins, config, domain/sender policy writes, and API-key management |

## Response shape

```json
{
  "success": true,
  "data": {},
  "pagination": {}
}
```

Errors:

```json
{
  "success": false,
  "error": "Error message"
}
```

## Core operational endpoints

| Area | Representative endpoints |
|------|--------------------------|
| Users | `GET /users`, `POST /users`, `PUT /users/:id`, `DELETE /users/:id` |
| Aliases | `GET /aliases`, `POST /aliases`, `PUT /aliases/:id`, `DELETE /aliases/:id` |
| Auto aliases | `GET /auto-aliases`, `POST /auto-aliases`, `PUT /auto-aliases/:id`, `DELETE /auto-aliases/:id` |
| Queue | `GET /queue?page=&limit=&state=&protocol=&search=`, `GET /queue/stats`, `GET /queue/nodes`, `GET /queue/:uid`, `POST /queue/:uid/retry`, `POST /queue/:uid/bounce`, `DELETE /queue/:uid`, `POST /queue/bulk/{retry,bounce,delete}` `{uids}`, `POST /queue/adopt` `{fromNode \| unowned: true, dryRun}` (admin); each takes `?serviceId=` for the Robin service to ask |
| Robin metrics | `GET /metrics/live`, `GET /metrics/history`, `GET /metrics/raw`, `GET /metrics/stats` |
| Robin config (`PUT` takes `{config, expectedSha256?}`: the `sha256` of the version the change is based on, or `null` for a new file; HTTP 409 when the file has changed since) | `GET /robin-config/files`, `GET /robin-config/server-ids`, `GET /robin-config/file/:fileName?serverId=`, `PUT /robin-config/:serverId/:fileName`, `DELETE /robin-config/:serverId/:fileName`, `POST /robin-config/reload` |
| Dashboard | `GET /dashboard`, `GET /dashboard/fleet` |
| Fleet | `GET /fleet/services`, `GET /fleet/services/enabled`, `GET /fleet/services/:serviceId` plus create/update/delete and health checks |
| Fleet capabilities | `GET /fleet/capabilities` (per service: each feature's `available` and `reason`; per type: what any enabled service can do), `GET /fleet/capabilities/matrix` (the same rules for every setup, for Fleet → Docs) |
| Fleet sync | `GET /fleet/services/:serviceId/sync`, `POST /fleet/services/:serviceId/sync/request`, and agent manifest/file/status routes (agent-credential auth) |
| Telemetry alert issues | Admin-only `GET /telemetry-alert-issues[?status=&limit=&offset=]`, `GET /telemetry-alert-issues/:id`, `POST /telemetry-alert-issues/:id/dismiss` and `/resume`; API keys need `telemetry:read` to read and `telemetry:manage` to change; mutations require `expectedRevision`, return `409` for stale state, and are CSRF-protected |
| Fleet agent channel | `GET /fleet/agent/commands?actions=&ack=` (agent long-poll for queued actions; `ack` lists the previous poll's command ids), `POST /fleet/agent/commands/:commandId/result`, plus enroll/heartbeat/metrics/logs pushes — agent-credential auth |
| Modules | Catalog, activation, installation lifecycle, runtime status, and authenticated module-backend proxy routes |
| Rspamd | `GET /rspamd/status`, `GET/PUT /rspamd/settings`, `GET/PUT /rspamd/config`, `GET /rspamd/config/scopes`, `PUT/DELETE /rspamd/config/files/:key`, `POST /rspamd/reload`, `GET /rspamd/rules`, `POST /rspamd/rules/preview`, `PUT /rspamd/rules`, `GET/PUT /rspamd/classifiers`, `POST /rspamd/scan`, `POST /rspamd/scan-file`, `GET /rspamd/scans`, `GET /rspamd/scans/:id`, `POST /rspamd/scans/:id/replay`, `POST /rspamd/scans/:id/learn`, `POST /rspamd/scans/:id/fuzzy`, DKIM domain/selector endpoints, training corpus endpoints |
| ClamAV | `GET /clamav/status`, `GET/PUT /clamav/config`, `GET /clamav/config/scopes`, `DELETE /clamav/config/files/:key`, `GET /clamav/config/rendered`, `POST /clamav/reload`, `POST /clamav/scan` |
| Cyrus IMAP | `GET /cyrus/sessions`, `GET /cyrus/quota` (optional `user`), `GET /cyrus/users/:user` |
| Dovecot | `GET/PUT /dovecot/config`, `PUT/DELETE /dovecot/config/files/:key`, `GET /dovecot/config/scopes`, `GET /dovecot/config/rendered`, `POST /dovecot/reload`, `GET /dovecot/sessions`, `POST /dovecot/sessions/kick` `{user}`, `GET /dovecot/quota`, `GET /dovecot/users/:user` |
| Postfix | `GET/PUT /postfix/config`, `PUT/DELETE /postfix/config/files/:key`, `GET /postfix/config/scopes`, `GET /postfix/config/rendered`, `POST /postfix/reload`, `POST /postfix/flush`, `GET /postfix/queue`, `GET /postfix/queue/:queueId`, `POST /postfix/queue/actions` `{action: hold\|release\|requeue\|delete, queueIds}`, `POST /postfix/queue/:queueId/deliver` |
| Redis | `GET/PUT/DELETE /redis/config`, `GET /redis/config/scopes`, `GET /redis/config/rendered`, `POST /redis/reload`, slowlog/clients/bgsave/bgrewriteaof/stats-reset ops |
| Postgres | `GET/PUT/DELETE /postgres/config`, `GET /postgres/config/scopes`, `GET /postgres/config/rendered`, `POST /postgres/reload`, activity/locks/vacuum/analyze/stat-statements ops |
| MariaDB | `GET/PUT/DELETE /mariadb/config`, `GET /mariadb/config/scopes`, `GET /mariadb/config/rendered`, `POST /mariadb/reload` (re-apply), `GET /mariadb/processes`, `POST /mariadb/processes/kill` `{id, scope: query\|connection}`, `GET /mariadb/transactions`, `GET /mariadb/schemas`, `GET /mariadb/tables?schema=`, `POST /mariadb/analyze` `{table: schema.table}`, `GET /mariadb/statements`, `POST /mariadb/stats/reset` |
| Logs | `GET /logs?serviceType=...&serviceId=...` |

Fleet-service config endpoints share the per-instance override model: `?serviceId=`
selects the scope (`default` is the shared base; any other id is a per-instance
override that stores only its delta). `GET .../config/scopes` lists the scopes;
`DELETE` (`.../config` for redis/postgres/mariadb, `.../config/files/:key` for the
file-based services) resets an instance's override back to the base.

Postfix, Dovecot and Rspamd runtime actions (queue, sessions, quota, reload,
flush) run on the service's host through its robin-agent. `GET /fleet/capabilities`
says which a service's setup supports, and actions fail with `400` when no agent
can run them.

## Modules endpoints

Robin Admin stores installation state and any signed leases locally.
See [external requests and privacy](module-protocol.md#external-requests-and-privacy)
for details of catalogue sync, activation and renewal.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/modules` | List merged module state for the UI, including local install metadata, activation state, and runtime availability |
| GET | `/modules/:slug` | Return one merged module view |
| POST | `/modules/sync` | Admin-only manual catalog refresh from the configured authority |
| POST | `/modules/:slug/activate` | Admin-only license activation against the configured authority |
| POST | `/modules/:slug/refresh-license` | Admin-only request to validate and renew the current lease |
| POST | `/modules/:slug/purchase-click` | Notify the catalogue service when a user follows a module licensing link. A `202` response confirms local acceptance only. |
| POST | `/modules/:slug/install` | Install a policy-approved module version |
| POST | `/modules/:slug/upgrade` | Upgrade a module through the host installer |
| POST | `/modules/:slug/start` | Start an installed module |
| POST | `/modules/:slug/stop` | Stop an installed module |
| POST | `/modules/:slug/uninstall` | Remove module containers while preserving named volumes |
| GET | `/modules/:slug/status` | Return host-installer status |
| GET | `/modules/:slug/jobs/:jobId` | Poll an installation lifecycle job |
| Various | `/modules/:slug/*` | Proxy authenticated requests to an active module backend |

Module responses include these runtime fields in addition to the catalog/install/license fields:

```json
{
  "runtimeAvailable": true,
  "runtimeStatus": "reachable",
  "runtimeMessage": "Module runtime is reachable."
}
```

- Hosted module navigation should only be shown when `active` is `true` and `runtimeAvailable` is `true`.
- If the authority is down, `GET /modules` still returns cached local state; catalog sync, activation, and renewal requests fail.
- Robin Admin proxies active module API traffic to the configured sibling backend.
  Browser traffic stays same-origin; Robin Admin remains the authentication and
  CSRF boundary.

### Module configuration store

A module can take its settings from a table that only Robin Admin writes
(see [module configuration store](module-protocol.md#module-configuration-store)).
These endpoints are admin-only, and an API key needs the `admin:*` scope.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/module-config/:slug` | The module's table name, whether it is provisioned, and each row's `serviceId`, `fileName`, `sha256` and `updatedEpoch` |
| GET | `/module-config/:slug/:serviceId/:fileName` | One row with its `payload` |
| PUT | `/module-config/:slug/:serviceId/:fileName` | Write one row. Body: `{payload, expectedSha256, reload?}` |
| DELETE | `/module-config/:slug/:serviceId/:fileName` | Delete one row. Body: `{expectedSha256, reload?}` |
| POST | `/module-config/:slug/reload` | Ask the module to read its store now |
| GET | `/module-config/:slug/:serviceId/:fileName/revisions?limit=` | The row's writes and deletes, newest first (up to 200 are kept) |
| GET | `/module-config/:slug/:serviceId/:fileName/revisions/:id` | One revision with the document written |

- `expectedSha256` is required: the `sha256` of the row the change is based on, or `null` for a row that does not exist yet. HTTP 409 means the row has changed since.
- `payload` is a JSON object of at most 1 MiB as JSON text (HTTP 413 above that) without the NUL character (`\u0000`) in any string or name (HTTP 400), which the database cannot store.
- After a write or delete Robin Admin asks the module to reload, unless `reload` is `false`. The answer is in `data.reload`: `ok`, `status`, `applied`, the module's own `sync` report, and `error`.
- The write stands whatever the module answers. `applied: false` with an `error` means the module refused the rows and kept its previous settings. `ok: false` means the module could not be asked; it reads the rows when it next starts or polls.
- HTTP 409 with a message about provisioning means the table is missing, has another shape, or is not writable by Robin Admin's database role.

## Configuration endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/config/reporting-usage` | Return raw DMARC, TLSRPT, and forensic report counts, date ranges, and storage usage |
| POST | `/config/cleanup-reporting` | Delete raw DMARC, TLSRPT, and forensic reports older than `retentionDays` (1 to 3650; the saved raw report retention when left out) |
| POST | `/config/cleanup-audit-log` | Delete audit log entries older than `retentionDays` (1 to 3650; the saved audit log retention when left out, which deletes nothing while that is `0`) |

## Security settings endpoints

Security policy is exposed through the existing config API. Admin-only writes require the `admin:*` API-key scope or an admin browser session.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/config` | Return visible settings; admins receive security settings too |
| PUT | `/config` | Update settings such as login protection, CSRF, IP allowlists, CORS origins, ingestion policy, and API-key max lifetime |
| POST | `/config/ingestion-secret` | Rotate the shared report-ingestion secret |
| POST | `/config/clear-login-locks` | Clear active login lockouts for one email or all emails |

IP jail enforcement happens before auth checks and applies to all `/api` endpoints.

## Rspamd endpoints

Rspamd is managed as an isolated integration. Availability depends on readable mounts plus a reachable controller, not on Robin.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/rspamd/status` | Runtime status for controller ping/health/auth, normal-worker ping, Robin signing-query sync, and mount readability/writability |
| GET | `/rspamd/settings` | Return control-plane settings (enable flag, Robin query sync, URLs, paths, and `hasControllerPassword` / `hasEnablePassword`; the passwords themselves are write-only) and current status |
| PUT | `/rspamd/settings` | Update Rspamd enablement, Robin query sync, controller URLs, and mount paths; send `rspamdControllerPassword` / `rspamdEnablePassword` to set a password, `""` to clear it, or leave it out to keep it |
| GET | `/rspamd/config` | Return managed DKIM/Bayes policy plus per-file managed/unmanaged state |
| PUT | `/rspamd/config` | Update managed DKIM/Bayes policy and per-file management toggles for `dkim_signing.conf` and `classifier-bayes.conf` |
| GET | `/rspamd/rules` | Return the structured rules document, per-family management toggles, validation state, and rendered file previews |
| POST | `/rspamd/rules/preview` | Validate and render a draft rules document without persisting it |
| PUT | `/rspamd/rules` | Persist the structured rules document and write generated `actions.conf`, `groups.conf`, `settings.conf`, `composites.conf`, `multimap.conf`, and managed `maps/*.map` files |
| GET | `/rspamd/classifiers` | Return scan-lab defaults, fuzzy presets, controller reachability, and discovered statfile/classifier status |
| PUT | `/rspamd/classifiers` | Update default scan transport, optional classifier override, and fuzzy presets |
| POST | `/rspamd/scan` | Scan a raw RFC822 message with optional outbound metadata (`envelopeFrom`, `recipients`, `clientIp`, `helo`, `hostname`, `authenticatedUser`, `settingsId`, `queueId`) |
| POST | `/rspamd/scan-file` | Scan one uploaded RFC822 message as `application/octet-stream`; metadata can be supplied in the `X-Rspamd-Scan-Metadata` JSON header |
| GET | `/rspamd/scans` | List persisted scan history for the selected Rspamd service |
| GET | `/rspamd/scans/:id` | Return one stored scan run, its raw message, full JSON result, and follow-up actions |
| POST | `/rspamd/scans/:id/replay` | Replay one stored scan with the original message, metadata, and transport |
| POST | `/rspamd/scans/:id/learn` | Learn one stored scan as `spam` or `ham`; `classifier` is optional |
| POST | `/rspamd/scans/:id/fuzzy` | Add or remove one stored scan from fuzzy storage using a preset or explicit `flag`/`weight` |
| GET | `/rspamd/dkim/domains` | List DKIM domains with their active and staged selectors |
| POST | `/rspamd/dkim/domains` | Create DKIM domain policy |
| PUT | `/rspamd/dkim/domains/:id` | Update domain, signing domain, and rotation policy |
| GET | `/rspamd/dkim/signing-stats` | For each domain, messages Robin signed and failed to sign over the last 24 hours: `{ domainId, signed, failures, failuresByReason }`, with `signed` and `failures` `null` when no Robin reported them |
| GET | `/rspamd/dkim/domains/:id/selectors` | List selector history for one domain; a staged selector carries `delivery` (`mode`, `delivered`, `pending` signers, and a `reason` when it waits for more than an agent) |
| POST | `/rspamd/dkim/domains/:id/keys` | Generate a key for a domain, staged; `409` while the domain has a staged key |
| POST | `/rspamd/dkim/domains/:id/rotate` | Generate a replacement key, staged; `409` while the domain has a staged key |
| POST | `/rspamd/dkim/domains/:id/import` | Import a PEM private key (`selector`, `privateKey`), staged; `409` while the domain has a staged key |
| POST | `/rspamd/dkim/selectors/:id/check` | Check a staged key's DNS record and delivery now, and promote it if both hold |
| POST | `/rspamd/dkim/selectors/:id/promote` | Promote a staged key without waiting for its checks; needs `{ "confirm": true }` |
| POST | `/rspamd/dkim/selectors/:id/revoke` | Revoke a staged or retired selector |
| POST | `/rspamd/training/import-file?label=spam&fileName=batch.tar.gz&serviceId=...` | Upload one raw `.eml`, `.mbox`, `.zip`, `.tar`, `.tar.gz` or `.tgz` as `application/octet-stream`; its messages are stored and learned |
| GET | `/rspamd/training/imports/:id` | Fetch one import job |
| GET | `/rspamd/training/samples` | List stored training samples with `page`, `limit`, `label`, `status`, `source` (`report` for mail users reported, `import` for uploads) and `search` (file name, hash or reporter) filters |
| POST | `/rspamd/reports/learnspam`, `/rspamd/reports/learnham` | Keep one message a mail user reported and have Rspamd learn it. Ingestion authentication, not an admin session; see below |
| GET | `/rspamd/training/samples/:id` | Fetch one stored sample |
| POST | `/rspamd/training/samples/:id/learn` | Relearn one stored sample with its current label |
| POST | `/rspamd/training/samples/:id/relabel` | Change label (`spam`/`ham`) and relearn |
| DELETE | `/rspamd/training/samples/:id` | Delete a stored sample and its file |

### Rspamd scan example

`POST /api/rspamd/scan`

```json
{
  "serviceId": "rspamd-core",
  "transport": "checkv2",
  "rawMessage": "From: sender@example.com\nTo: user@example.net\nSubject: test\n\nHello world\n",
  "envelopeFrom": "bounce@example.com",
  "recipients": ["user@example.net"],
  "clientIp": "203.0.113.10",
  "helo": "mail.example.com",
  "authenticatedUser": "customer-42",
  "settingsId": "outbound-customer"
}
```

### Spam and ham reports from mail users

Robin's `learnspam` and `learnham` bots can post what users report here in place of the Rspamd
controller: set the bot's endpoint to `<admin>/api/rspamd/reports`. Each message is kept in the
training corpus with who reported it and the address it was sent to, Rspamd learns it, and it shows on
**Rspamd -> Training**, where **Source** narrows the list to reports. A wrong report is undone there
with **Mark Ham** / **Mark Spam** or **Delete**.

- The body is the raw message, sent as `message/rfc822` or `application/octet-stream`, up to the
  report ingestion size limit. `?serviceId=...` names the Rspamd service when there are several.
- The Rspamd service needs a training directory, as for imports.
- `X-Robin-Reporter` names the authenticated user who sent the report and `X-Robin-Report-Address`
  the reporting address. Robin sends both.
- The answers are those of the Rspamd controller: `200` learned, `208` the message is already in the
  corpus (its label is left as it is, also when this report gives the other one; a sample kept but
  not yet learned is learned now), `502` kept but Rspamd did not learn it (it shows as failed and can
  be relearned), `400` empty body, `413` over the size limit, `415` another content type, `429` the
  reporter is over the day's allowance, `503` the Rspamd service has no training directory set, `500`
  the message could not be kept.
- One reporter's reports add at most 200 new samples in 24 hours
  (`RSPAMD_REPORTED_SAMPLES_DAILY_PER_REPORTER`); reports from senders who were not signed in share
  one allowance. A message already in the corpus does not count. The newest 20000 reported samples
  are kept (`RSPAMD_REPORTED_SAMPLES_MAX`): older ones are removed with their files, and Rspamd keeps
  what it learned from them. Imported samples are not counted or removed. `0` sets no limit.
- Access is that of the other bot ingestion endpoints: a trusted source address, an API key with the
  `reports:ingest` scope, or the ingestion secret. One of them is always required here, also when
  **Report ingestion authentication** is turned off, as whoever may post reports here can change
  what Rspamd learns. Trust only the networks your mail servers post from.
- Rspamd is asked to learn with the service's enable password. When Rspamd refuses it (`401` or
  `403`), the controller password is tried.

### Rspamd training import example

```json
{
  "label": "spam",
  "files": [
    {
      "name": "batch.zip",
      "contentBase64": "<base64-data>"
    }
  ]
}
```

### Larger raw upload example

```text
POST /api/rspamd/training/import-file?label=spam&fileName=batch.tar.gz
Content-Type: application/octet-stream
X-CSRF-Token: <token>
```

Body: raw file bytes

### Managed DKIM selector behavior

- Selector format is date-first: `20260504`, then `20260504a`, `20260504b`, etc.
- PostgreSQL stores selector metadata, public key material, state, retention timestamps, and the private key, encrypted with `ROBIN_ADMIN_ENCRYPTION_KEY`.
- A new key is `staged` and is promoted to `active` once its TXT record is published and every signing Robin has it; see [DKIM keys](dkim-keys.md).
- The fleet agent delivers each enabled domain's active key to `local.d/dkim/<domain>.<selector>.key`, and `dkim_signing.conf` gains a `domain { }` block naming it. A promotion reaches Rspamd on the agent's next sync.
- Retired keys are kept for the domain's retention window, then deleted from the database.
- Keys are delivered only when `dkim_signing.conf` is managed and an agent applies Rspamd config; over an ssh exec prefix the agent cannot deliver files.
- Rules management persists one service-scoped structured document and renders managed files server-side before save.
- Robin's own `rspamd.json5` stays under **Fleet -> Robin -> Config** as a
  Robin-owned file.
- Fleet Services owns Rspamd service registration and endpoints; the Rspamd workspace owns managed files, metrics, and training.

### DKIM signing key for Robin

`GET /api/dkim/signing-key?domain=<domain>` returns the active DKIM key Robin
signs a domain's mail with. It takes an API key only, with the `dkim:read-key`
scope (or a wildcard that covers it); a browser session gets `401`. Responses
carry `Cache-Control: no-store`.

```bash
curl -H "Authorization: Bearer <api-key>" \
  "https://admin.example.com/api/dkim/signing-key?domain=example.com"
```

```json
{
  "domain": "example.com",
  "selector": "20260504",
  "pem": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
}
```

- `domain` in the response is the signing domain (`d=`) the key signs as, which
  may differ from the domain asked for. The domain is matched case-insensitively.
- Only an enabled domain's active key is served: never a staged, retired or
  revoked one.
- `400` when `domain` is missing or not a domain name; `401` without a valid
  API key; `403` for a key without the scope; `404` when the domain has no
  active key, or its active key's private key is not held by Robin Admin.
  Errors use the usual `{ "success": false, "error": "..." }` shape.
- Robin sends a domain's mail unsigned on `404` without counting a failure, so
  an active key Robin Admin does not hold shows only as the DKIM page's
  warning; import it. On `401` or `403` it sends the mail unsigned and counts
  `key_unauthorized`; on a `5xx`, a timeout or no answer it uses its last
  answer for the domain, or defers the mail and counts `lookup_failed`.
- Reads are audited as `dkim.signing_key_read`, at most once an hour for each
  API key, domain and selector. The private key is never logged.
- The endpoint is rate limited with the high-volume ingestion limits, since
  Robin reads keys as it signs. Robin keeps each answer in memory for its
  `robinAdmin.cacheSeconds` (60 by default) rather than asking for every
  message.

## Raw reporting endpoints

These endpoints ingest or browse raw evidence. Ingestion endpoints accept requests from an explicitly configured trusted-ingestion-CIDR allowlist, which is empty by default — no source is trusted without a credential until an operator opts one in under **Administration -> Reporting**. A common opt-in for co-located deployments is localhost and common local/container networks:

```text
127.0.0.0/8
::1/128
10.0.0.0/8
172.16.0.0/12
192.168.0.0/16
fc00::/7
```

Requests from source IPs not on that list require either `reports:ingest` API-key scope or:

```text
X-Robin-Admin-Ingest-Secret: <shared-secret>
```

### DMARC

| Method | Path | Description |
|--------|------|-------------|
| POST | `/dmarc/reports` | Ingest DMARC aggregate report |
| GET | `/dmarc/reports` | List raw reports |
| GET | `/dmarc/reports/:id` | Get one raw report |
| GET | `/dmarc/stats` | Summary counters |
| GET | `/dmarc/chart` | Chart data for the raw workspace |

### TLS-RPT

| Method | Path | Description |
|--------|------|-------------|
| POST | `/tlsrpt/reports` | Ingest TLS-RPT report |
| GET | `/tlsrpt/reports` | List raw reports |
| GET | `/tlsrpt/reports/:id` | Get one raw report |
| GET | `/tlsrpt/stats` | Summary counters |
| GET | `/tlsrpt/chart` | Chart data |
| GET | `/tlsrpt/domains` | Domain rollup for the raw page |

### Forensic

| Method | Path | Description |
|--------|------|-------------|
| POST | `/forensic/reports` | Ingest forensic / AFRF report |
| GET | `/forensic/reports` | List raw reports |
| GET | `/forensic/reports/:id` | Get one raw report |
| GET | `/forensic/stats` | Summary counters |
| GET | `/forensic/chart` | Chart data |

## Reporting intelligence endpoints

These power the workflow-oriented reporting pages.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/reporting/timeframe` | Resolve the requested or data-relative reporting window |
| GET | `/reporting/overview` | Reporting overview summary |
| GET | `/reporting/sources` | Sending services across all observed domains |
| POST | `/reporting/sources/:key/review` | Record an operator classification for a source |
| POST | `/reporting/sources/resolve` | Refresh PTR, FCrDNS, and provider identification |
| GET | `/reporting/domains` | Fleet domain-conformance summary |
| GET | `/reporting/domains/:domain` | Evidence and posture for one domain |
| GET | `/reporting/records` | Filterable record-level evidence for Explorer |

## Pagination and filtering

Patterns vary slightly by area:

- classic list endpoints often use `page` + `limit`
- reporting issues use `limit` + `offset`
- reporting and raw report views support date and domain-oriented filters
- raw report workspaces also support server-side sorting controls

## Error codes

| Status | Meaning |
|--------|---------|
| 200 | Success |
| 400 | Validation or malformed input |
| 401 | Not authenticated |
| 403 | Authenticated but not allowed, CSRF failed, or IP is not allowed |
| 429 | Rate limited or login locked |
| 404 | Resource not found |
| 500 | Server error |

### Cyrus IMAP operations

All paths below include the `/api` prefix and require an authenticated
administrator, matching the Dovecot operational API. Each requires the
`serviceId` query parameter for a registered agent-backed Cyrus service.

- `GET /api/cyrus/sessions?serviceId=mailbox` returns process rows with
  `pid`, `service`, `host`, `ip`, `user`, `mailbox` and `state`.
- `GET /api/cyrus/quota?serviceId=mailbox` returns `{ available, reason, rows }`.
  Add `user=<mailbox-user>` to query one root. Rows contain `root`, `user`,
  `storageUsedKiB`, nullable `storageLimitKiB` and `storagePercent`,
  `messages`, and `folders`.
- `GET /api/cyrus/users/:user?serviceId=mailbox` returns
  `{ user, exists, fields: { path }, quota }`. Unknown users return
  `exists: false`, empty `fields` and `quota: null`. URL-encode the user.

Responses use the standard `{ success, data }` envelope. Missing service IDs
or operational failures return 400; unauthenticated and unauthorized callers
receive 401 and 403. No Cyrus config, reload or disconnect endpoints exist.

The shared `/api/metrics` endpoints accept `serviceType=cyrus` for live,
history, stats and raw output. Agent metric pushes use `prometheus`, optional
`proc` (empty when idle), and optional `version` fields. The first collector
must succeed; an unreadable report records a failed collection observation.
