# Robin MTA

Management interfaces for the Robin Mail Transfer Agent.

## Queue management

The Queue page lists the messages in Robin's relay queue and acts on them. It reads
everything through Robin's client API (`/client/queue/*`), so it works with every
queue backend, and the service selector picks the Robin service it asks. A MariaDB
or PostgreSQL queue is shared, so any service lists every node's items. Robin Admin
needs no access to Robin's queue table.

> **Gotcha**: Robin must be running for the Queue page to work. Robin Admin gives a
> read from Robin 25 seconds, and a change such as a bulk bounce five minutes, including
> the bounces it sends on to the nodes that own the items.

### Queue item fields

| Field | Description |
|-------|-------------|
| **UID** | Robin's queue UID |
| **State** | `READY`, `CLAIMED` or `DEAD` |
| **Owner node** | The node holding the message files; `–` when no node owns the row |
| **Protocol** | Delivery protocol, such as `esmtp` |
| **Retries** | Delivery attempts so far |
| **Created** | When the message entered the queue |
| **Last error** | The last delivery attempt's error |

### Queue states

| State | Description |
|-------|-------------|
| `READY` | Waiting for its first or next delivery attempt |
| `CLAIMED` | Being delivered by a node |
| `DEAD` | Robin gave up; kept until deleted |

The **All** filter includes dead items; Robin's own list leaves them out unless asked.

### Filtering

- **State**: All, Ready, Claimed or Dead, with each state's count.
- **Search**: part of a queue UID or session UID.

### Queue actions

- **Retry**: try delivery again now
- **Delete**: remove from the queue without delivering
- **Bounce**: send the sender a delivery failure notice and remove the item

Retry and delete act on any item through the chosen service. A bounce reads the
original message, which only the owner node holds, so Robin bounces only its own
items and rows no node owns. Robin Admin sends each other item on to the service
running its owner node, and reports how many went through each service. It names the
items it could not bounce, with the reason: no enabled service runs the node, the
node's service does not answer, or the item was being delivered, already dead or gone.

### Queue nodes

When a service runs a node with a `queue.nodeId`, the Queue page shows the queue's
nodes: the service running each node, and the rows each node owns by state. Row
counts come from Robin's `robin_queue_rows` metric, so they appear once the metrics
poller has collected a sample from the last ten minutes. The table also lists rows no
node owns, and nodes that own rows but no enabled service runs.

Robin reports the ID of the queue it uses, the same on every node sharing it, in its
`robin_queue_info` metric and queue information. Robins on separate queues are listed
apart, each queue with its own services and rows no node owns, and rows move only
between nodes of one queue. A queue no node has an ID on, such as a Robin's own MapDB
queue, is not listed. Robins too old to report a queue ID are listed together, as one
queue.

A Robin without a `queue.nodeId` on a queue other nodes share is flagged: the rows it
queues have no owner, so other nodes may claim them while their message files are only
on it. Set its `queue.nodeId` and restart it, then **Adopt** the rows no node owns into
it.

Administrators can move rows between nodes, as described in Robin's queue
documentation. Each move first asks the receiving node what it would take, without
changing anything, and is recorded in the audit log as `queue.adopt`.

- **Adopt** on **No owner** gives the rows from before node ownership to the chosen
  node. Do this before a second node joins, choosing the node that holds their files.
- **Retire** appears on a node whose service does not answer, or that no service runs.
  Stop the node first and copy its `<storage.path>/queue/` folder to the same path on
  the receiving node, then adopt its rows. Robin leaves rows whose files are missing,
  and rows under a live claim, with the retired node; adopt again once they can move.
  Once nothing is left, the dialog offers to disable the retired service in Robin
  Admin. It stays registered and can be enabled again.

Robin Admin learns a service's node ID and queue ID by asking it, and remembers them
while the server runs, so a stopped service's node is matched to it until Robin Admin
restarts. A bounce of an item another node owns goes to the service running that node
on the same queue.

---

## Configuration

The Config page provides a form-based interface for Robin MTA configuration.

### Configuration files

Robin uses JSON5 configuration files in the `cfg/` directory:

| File | Purpose |
|------|---------|
| `server.json5` | SMTP server settings |
| `client.json5` | SMTP client defaults |
| `queue.json5` | Queue processing settings |
| `storage.json5` | Email storage settings |
| `dovecot.json5` | Dovecot integration |
| `relay.json5` | Relay settings |
| `clamav.json5` | Virus scanning |
| `rspamd.json5` | Robin's consumer-side Rspamd scan/signing settings |
| `bots.json5` | Bot configurations |
| `properties.json5` | General properties |

### Config tabs

Each configuration file has its own tab with a form-based UI:
- Boolean options show as toggles
- Text options show as inputs or textareas
- Arrays show as editable lists
- Objects show as nested forms

### Server overrides

Robin supports per-server configuration overrides:
1. Default configuration applies to all servers
2. Server-specific overrides are saved with a server ID
3. Use "Save As Override" to create server-specific config

The **fleet services** (rspamd, dovecot, postfix, clamav, redis, postgres) now
share this same layered model — a `default` base plus per-instance delta
overrides. See [fleet.md](fleet.md#per-instance-config-overrides).

### Config diff

The Config Diff page shows differences between:
- Default configuration
- Server-specific overrides

This helps identify what's customized per server.

Saving configuration does not apply it to a running process. **Sync now**
requests an authenticated reload from the separately selected **Reload target**.
The configuration's server ID selects database overrides; it is not a fleet
service ID and is never used as an implicit management endpoint.

### Form field types

The config form automatically renders appropriate controls:
- `boolean` → Toggle switch
- `string` → Text input (textarea for long values)
- `number` → Number input
- `array` → List with add/remove buttons
- `object` → Nested form section

### Saving configuration

When you save configuration:
1. Form data is serialized to JSON
2. Sent to backend API
3. Written to the configured PostgreSQL config-store row
4. Reported as saved, with runtime application still unconfirmed

The UI parses JSON5 before saving structured JSON. Database save success is not
proof that Robin accepts the setting, has loaded it, or can hot-apply it.

### Applying and reading back configuration

Admin calls `POST /config/reload` on the selected Robin service's metrics base
URL. Both management APIs use the provisioned Basic credential in
`ROBIN_API_AUTH`; Admin will not issue anonymous reloads. The configured default
uses `ROBIN_METRICS_URL` (default `http://localhost:8080`). Explicit fleet targets
must be registered, enabled, and have a metrics URL; errors never fall back to a
different service. Requests have a 30-second timeout and do not follow redirects
with management credentials.

The Admin endpoint is `POST /api/robin-config/reload` with
`{ "serviceId": "fleet-west" }` or `{ "serviceId": "default" }`.
The former ambiguous `{ "serverId": ... }` body is rejected. An HTTP 200 from an
old Robin API without `applied: true` remains **unconfirmed**, not success.

Robin's `applied: true` and `scope: "configuration-snapshot"` confirm that its
configuration snapshot was replaced, not that listeners, SQL authentication,
queue workers or scanners were reconstructed. A `restartRequired: true`
response is shown as **restart needed**. Admin never restarts Robin as part of a
save or reload. Plan and verify restart-only changes separately.

**Check runtime** reads `GET /config/status` through the authenticated
`GET /api/robin-config/runtime-status?serviceId=...` proxy. It shows the selected
process's redacted loaded-source fingerprints, automatic/manual reload availability
and sync status. These are not inferred from database saves. Source hashes cover
successfully parsed source JSON with recursively sorted keys and compact UTF-8
encoding, before secret/magic expansion; they do not prove live listener or pool
settings. They need not equal order-dependent hashes of database rows. If the running Robin
version does not support readback, the UI reports that failure explicitly.
Apply state starts as unknown after reopening the page; an earlier browser
success message is not durable evidence of the current runtime.

Both proxy endpoints require the admin role and `admin:*` API-key scope.
Reload attempts record the actual target, upstream status, confirmation and
restart requirement in the audit log. Saved rows and reload outcomes are not
silently treated as an audited live migration.

### Rspamd relationship

Robin Admin exposes a separate **Fleet -> Rspamd** workspace for:

- native `local.d` Rspamd config management
- DKIM key generation and rotation
- training corpus upload and learn actions

Robin's own `rspamd.json5` remains under **Fleet -> Robin -> Config** because it
is Robin's consumer configuration. It is not synchronized from the Rspamd
workspace; operators update it as part of Robin-side configuration.

The production suite uses **Rspamd as the single DKIM signer**. Existing Admin
key generation, sealed storage, selector overlap and agent delivery remain at
Rspamd's `local.d/dkim/<domain>.<selector>.key`. Robin's independent local signer
must stay disabled for that deployment. Required authenticated outbound signing
must defer when Rspamd fails to return a signature; DNS TXT publication, a saved
key or an acknowledged file write alone does not prove signing. Verify a real
authenticated submission and its resulting DKIM signature before declaring a
domain operational.

Where Robin signs itself instead (`dkimSigning.enabled` in its `rspamd.json5`),
it needs every key: Robin's config agent writes them to
`/usr/local/robin/cfg/dkim/`, Robin's default `keyPath`, or, without one, Robin
reads the active key from Robin Admin's API with `keySource: "robin-admin"` and
its `robinAdmin` settings. A new key is promoted only once every Robin that
signs has it. A Robin that misses a key sends that mail unsigned and counts it
as `key_missing`, which the DKIM signing failures alert reports. See
[DKIM keys](dkim-keys.md).

Fresh Admin managed policy uses
`path = "$LOCAL_CONFDIR/local.d/dkim/$domain.$selector.key"`,
`sign_authenticated = true`, `sign_local = false`, and
`allow_username_mismatch = false`. Existing stored operator policy is preserved,
not silently migrated. For the production suite, explicitly review the managed
Rspamd scope and set `rspamdDkimAllowUsernameMismatch:true` **only after** Robin
enforces explicit sender grants for both envelope and message From. Otherwise a
delegated sender can be incorrectly rejected by Rspamd or, with no upstream
authorization, arbitrary identities can be signed.

Admin-only `PUT /api/rspamd/config?serviceId=rspamd` accepts:

```json
{
  "managedConfig": {
    "rspamdDkimEnabled": true,
    "rspamdDkimPathTemplate": "$LOCAL_CONFDIR/local.d/dkim/$domain.$selector.key",
    "rspamdDkimSignAuthenticated": true,
    "rspamdDkimSignLocal": false,
    "rspamdDkimAllowUsernameMismatch": true,
    "rspamdDkimUseDomain": "header"
  },
  "fileManagement": { "dkim": true }
}
```

The managed root is `local.d/dkim_signing.conf`. Agent manifests append the
active per-domain selector/path map without changing those signing-policy
flags. Key rotation and a saved root remain distinct from successful delivery,
reload and a verified outbound signature; apply-only agents do not prove reload.

---

## Metrics

The Metrics page displays real-time and historical metrics from Robin MTA's Prometheus endpoint.

### Overview tab

The Overview tab shows:

#### Health tiles
- **Memory**: JVM heap usage percentage with color-coded status
- **JVM Threads**: Current live thread count
- **Total Received**: Cumulative emails received since Robin start
- **Total Delivered**: Cumulative successful deliveries
- **Total Rejected**: Sum of all rejections (RBL, virus, spam, DoS)
- **Delivery Rate**: Current messages per minute

#### Charts
- **Email Throughput**: Stacked bar chart showing delivered vs rejected over time
- **Delivery Rate**: Line chart showing messages/minute trend
- **Memory Usage**: Historical JVM memory utilization

#### Protection statistics
Shows cumulative counts for all protection mechanisms:
- RBL Rejections
- Virus Rejections (ClamAV)
- Spam Rejections (Rspamd)
- Rate Limit Hits
- Connection Limit Rejections
- Tarpit Triggers
- GeoIP Blocks
- Whitelist Bypasses

### Time Windows

Select different time ranges for historical data:
- **1h**: Last hour
- **6h**: Last 6 hours
- **24h**: Last 24 hours (default)
- **7d**: Last 7 days

### Raw output tab

Displays the raw Prometheus text format output from Robin's `/metrics/prometheus` endpoint.

### Metrics collection

Metrics are collected by a background poller:
- **Poll Interval**: 60 seconds by default
- **Retention**: 14 days by default
- **Storage**: Historical data stored in `metrics_history` table

Administrators can change the poll interval and retention in
**Administration -> Integrations -> Fleet operations**. The
`METRICS_POLL_INTERVAL` and `METRICS_RETENTION_DAYS` environment variables remain
startup defaults when no persisted setting exists.

> **Gotcha**: Robin MTA must be running and accessible for live metrics. Historical data is available even when Robin is down.

> **Gotcha**: Rate calculations require at least two data points. The first sample after Robin restart shows 0 rates.

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ROBIN_API_URL` | `http://localhost:8090` | Robin's HTTP endpoint |
| `METRICS_POLL_INTERVAL` | `60000` | Poll interval in milliseconds |
| `METRICS_RETENTION_DAYS` | `14` | How long to keep historical data |
| `METRICS_POLL_CONCURRENCY` | `8` | Services polled at once |
| `METRICS_POLL_TIMEOUT_MS` | `10000` | Time given to each request to a service |
