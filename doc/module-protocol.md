# Robin module protocol 1.0

## Module setup

Robin Admin starts independently of the module catalogue. Enable **Modules**
under **Administration → Integrations → Capabilities** when you want to host
additional tools. Review the [server settings](configuration.md#modules) and
configure a separate proxy secret for each backend that requires one.

Choose how to manage the installation.

- **Existing deployment** — register its frontend and backend in `MODULES_BOOTSTRAP_JSON`.
  For example, the Robin Tools containers on the suite network are `suite-tools-ui`
  and `suite-tools`. Use the owning deployment to update or remove these containers.
- **Host installer** — configure the [installer](../installer/README.md), its
  signing secret and a local policy allowing the specific module and version.
  The default policy permits no installations.

To discover releases, configure the catalogue signing root for production,
open **Modules** and choose **Sync catalog**. Review the version, publisher
and deployment requirements. If the module requires activation, enter the
key for this installation under **License activation** and select **Activate**.
For an installer-managed deployment, choose **Install** and check the job
status. Confirm that the module opens from the sidebar.

## External requests and privacy

Robin Suite operates [Robin Sheriff](https://sheriff.robinmta.com/), the central
catalogue and licensing service. Admin contacts it for the following operations.

| Operation | Data exchanged |
| --- | --- |
| Catalogue sync | Admin retrieves discovery metadata, signing keys and the signed catalogue. Manual sync also requests renewal for installed licensed modules. |
| Activation | Admin sends the module identifier, licence key, instance ID and fingerprint, public key, signed challenge, deployment hostname and Admin version when available. |
| Renewal | Admin sends the refresh credential, instance ID, public key, signed proof and deployment hostname. A lost response can be retried. Reactivation replaces the credential. |
| Image access | For restricted images, Admin requests short-lived registry grants for the approved release. See [image delivery](#image-delivery). |
| Module links | If the catalogue provides a **Purchase** or **Licensing** link, clicking it also sends the module identifier to Sheriff. The link opens even if the notification fails. |

Admin pins the signing root and retains the authority URL with the cached
licence. It stays with the configured authority during an outage. Changing
the authority requires reactivation. **Modules** shows the issuer, deployment,
last successful validation and cached state. Use **Validate and renew license**
to request an immediate check.

## Catalogue and release metadata

Robin Admin accepts catalogues matching `contracts/catalog-v1.schema.json`.
Production signatures must come from a key certified by the offline root.
The PEM setting accepts literal `\n` separators. Admin rejects unsigned
catalogues, uncertified online keys and unknown schema versions.

The public catalogue includes published and deprecated modules. Bootstrap
configuration records local installations without adding catalogue entries.
A licence alone creates no entry. Installed modules remain visible after
catalogue removal. Licensed modules still require a valid lease.

Sync updates the cached public metadata, including images. For licensed
installations, the signed activation or renewal response can also include
`data.release` with the same fields as a catalogue entry. Only this authenticated
response can supply `status: draft`. Admin verifies the signature and the
instance-bound lease before updating the installation’s release cache.
This leaves the public catalogue, installed version, runtime endpoints and
ownership unchanged. Bootstrap refresh preserves the cache and installer
ownership.

Admin discovers restricted updates during renewal. If a refresh fails or
returns malformed release metadata, Admin keeps the previous release.
An older public snapshot cannot replace it. A lease can renew successfully
even when the release metadata is stale or rejected.

Publishers are explicitly approved as `first-party` or `third-party`. Approval
identifies ownership and support responsibility. It gives publishers no
permission to supply Docker commands, mounts, networks, container names, host
paths, environment values, or secrets.

## Licence validation

A signed lease binds to the installation’s fingerprint and key. It lasts
up to 24 hours. If a transient failure prevents renewal, the cached lease
remains usable until its signed expiry, followed by up to 72 hours of signed
offline grace. Access ends no later than licence expiry. Admin uses signed
times for these checks. Explicit rejection immediately disables runtime and
delivery access.

Renewal is due halfway through the lease. Failed attempts have a
one-minute retry delay. Administrators can request immediate renewal with
`POST /api/modules/:slug/refresh-license`. The `lastValidatedAt` field records
the most recent successful validation.

The issuer displays a licence key only when issuing it. Each active instance fingerprint
uses one seat. **Used here** compares an activation with the local fingerprint.
Revoking an activation frees its seat. An installed draft remains usable with
a valid lease even though the public catalogue omits it.

## Image delivery

The catalogue supplies repository aliases, immutable digests, platforms and
delivery availability. The installer resolves these identifiers against local
policy. Public images use `public-ghcr`. For restricted images, an authenticated
proxy maps the alias to the publisher’s repository and keeps upstream
credentials on the service.

Installer actions are advertised only when the authenticated host capability
endpoint is reachable, in Docker mode, and approves the module. Capability reads
are shared and cached for five seconds, with a 1.5-second request deadline.
Compose/bootstrap runtimes are managed by their owning deployment, not these
controls. Installing or upgrading to the catalogue's latest version is refused with
HTTP 409 when its `minimumRobinAdminVersion` is newer than this Robin Admin; the
module's `newerRobinAdminRequired` field then holds the version it needs.
Install/upgrade additionally require an approved release version;
start/stop/uninstall require installer ownership and matching Docker labels.
Lifecycle management of older installed versions uses approved canonical container
names, not permission to pull an old image. If those names change, retain the old
version's policy until its containers are explicitly migrated. Uninstall keeps
data volumes but removes the installed runtime entry. A hidden draft must be
provisioned explicitly again (or published) to reinstall it after uninstall.

Private image pulls recheck live licence status, expiry, activation and seat
entitlement on token exchange and every proxied request. Grants are pull-only,
repository-scoped and live for at most five minutes, never beyond the lease or
licence expiry at issue time. After a seat reduction, the earliest activations
(creation time, then ID) retain entitlement. Already redirected CDN downloads
cannot be recalled. Revocation prevents subsequent proxy requests.

Module frontends execute in Robin Admin's browser origin. Only reviewed modules
should be approved until a separately isolated third-party frontend model exists.

## Runtime checks

Open **Modules** to inspect a missing sidebar entry. Check that the module is
active and its health URL is reachable from the Admin server. A healthy API
alone cannot verify frontend loading, identity or access permissions.

Admin probes the health URL with a credential-free `HEAD` request. Each attempt
has a three-second deadline. Connection failures, timeouts and HTTP 408, 425,
429, 502, 503 or 504 trigger one retry after 250 ms. Authentication errors,
missing routes and redirects fail immediately. Concurrent callers share the
probe. Admin caches success for ten seconds and failure for two. Once it has a
result for a module, a request waits at most 500 ms for the next probe and
shows the last result until that probe ends. A module whose health URL answers
more slowly than that can take one more refresh to show a change.

## Administrator identity

Each administrator has a database-generated, immutable UUID `uid`. Integer `id`
values remain the primary keys for existing APIs and foreign keys, but must not
identify people in new module grants. Existing accounts receive UUIDs once on
schema initialization. Login, `/api/auth/me`, profile and admin responses include
`uid`; hosted module frontends receive it in the `currentAdmin` prop.

Authenticated session calls to module backends include `x-robin-admin-uid` beside
the existing `x-robin-admin-id`, role, email and name headers. These values are
constructed by Admin, never forwarded from client-supplied identity headers.
Identity headers are attribution only. Backends must verify both their module
proxy credential and the request-bound signed assertion below; the frontend prop
and unsigned headers are not authorization credentials.

API-key calls omit `x-robin-admin-uid`, including when the key has a creator. Keys
have independent roles/scopes; creator attribution is not delegated access to that
person's grants. Existing integer attribution headers remain unchanged. A module
requiring per-user grants must reject missing UUIDs rather than falling back to
the integer ID or email. User-delegated/service-principal grants are not provided
by this change.

Sessions bind both ID and UUID; missing or mismatched UUIDs require login again.
Deployment therefore expires existing UUID-less browser sessions once. Profile
and account edits cannot change UUIDs. Backups/restores preserve them; deleting
and recreating an account generates a new identity, even if its ID/email is reused.
Cloning a database intentionally clones identities and is not identity isolation.
Restoring a pre-UUID backup cannot recover UUID-based grants without an explicit
mapping. Modules must deliberately verify any existing integer-grant migration;
Admin never automatically converts grants. Future SSO requires a separate mapping
from the provider's issuer/subject to this local UUID, not automatic email matching.

## Signed module identity

Every authenticated backend request carries `x-robin-module-identity`, a compact
Ed25519 JWS/JWT. Its protected header is `alg: EdDSA`,
`typ: robin-module-identity+jwt`, and a pinned `kid`. The assertion is minted
server-side for each request, expires after 30 seconds, and contains no tenant
data. Modules must reject missing/invalid assertions; there is no unsigned fallback.

Claims:
- `iss`: persistent identity-signing authority of this Admin deployment.
- `aud`: exactly one module slug, not a multi-audience array.
- `principal`: `admin` or `api-key`. For admins, `sub` is their immutable UUID.
  For API keys, `sub` is `api-key:<key id>`; it is not an administrator UUID.
- `adminId`, `name`, `email`, `role`: signed attribution/current host role.
  API-key creator IDs remain attribution only. Never infer a user's grants from
  an API-key assertion. Host roles do not imply customer/tenant membership.
- `iat`, `exp`, `issuedAtMs`: issuance/expiry and millisecond issuance time.
- `jti`: random UUID, consumed atomically once by the target backend.
- `method`, `target`: uppercase method and actual backend path including query,
  after Admin's URL construction/normalization, before Express router rewriting.
- `digest`: base64url SHA-256 of the exact forwarded body bytes; empty for GET/HEAD.
- `headersDigest`: base64url SHA-256 of UTF-8 compact JSON of ordered
  `[header-name, value]` pairs for `content-type`, `if-match`,
  `if-modified-since`, `if-none-match`, `if-unmodified-since`, `range`,
  `x-robin-instance-fingerprint`. Missing values are empty strings.

The reference verifier is `server/src/services/module-identity-protocol.ts`.
Module backends must implement the same protocol and pass its conformance
tests. Use a JOSE library; never implement signature algorithms yourself. Capture
raw body bytes with Express parser `verify` before parsing, and pass
`req.originalUrl`, method and bound headers to the verifier. Authorization must
use the verified result, not `x-robin-admin-*` headers. Do not log assertions.

Pin public trust through an operator-controlled read-only file
(`ROBIN_ADMIN_IDENTITY_TRUST_FILE`) or explicit `ROBIN_ADMIN_IDENTITY_TRUST_JSON`.
Never load keys from token-supplied URLs. Admin stores its dedicated identity key
encrypted in `admin_config`; it does not reuse catalogue or license-signing keys.
`MODULE_IDENTITY_TRUST_EXPORT_FILE` publishes only the issuer/public JWK set.
Bundled deployments mount this public directory writable only by Admin and
read-only in module backends. Fresh-install projects have separate public volumes.
Administration -> Integrations -> Modules can download the public trust document.

Back up the Admin database and `ROBIN_ADMIN_ENCRYPTION_KEY` together. Public trust
can be regenerated from that recovered encrypted state; never silently regenerate
a corrupt or undecryptable stored key. The encrypted `admin_config` value
`moduleIdentitySigningKey` uses the existing AES-256-GCM stored-secret envelope.
Its decrypted v2 JSON contains the stable `issuer`, `active`, optional `pending`
and `retiring` signing-key records, a frozen `affectedModules` list, and
per-module readiness acknowledgements bound to a key ID and SHA-256 fingerprint
of the exact public trust set. Legacy `{issuer,kid,privateKey}` records are
migrated in place without changing their issuer or key. Private keys remain
encrypted in the database and are never returned by the rotation API or included
in public trust.

Administration -> Security -> Module identity provides the staged rotation
workflow. Preparing publishes the active and pending public keys together.
Configured module backends must load that exact trust set and be explicitly
acknowledged with operator evidence before activation. Activation changes only
the signing key; the issuer stays stable and both verification pins remain
published. The signer and activation transition use shared/exclusive PostgreSQL
advisory locks so in-flight old-key signatures finish before the retention timer
starts. A retiring key remains published for at least six minutes: the verifier
accepts assertion lifetimes up to 60 seconds, plus a documented five-minute
safety margin.

After retention expires, an administrator prepares retirement, which republishes
the trust set without the old key. Each affected backend must load that exact
active-only set and be explicitly acknowledged before the old encrypted key is
finally removed. If the configured backend set changes during preparation, the
transition is blocked until readiness is repeated against the new set. Cancel is
available only before activation. Rollback is available while the old key remains
published and starts a fresh retention interval for the key being rolled back;
it is blocked once retirement trust has been published. No installer lifecycle
operation is treated as proof of trust readiness: the workflow requires explicit
operator evidence for each configured backend.

The trust export (`MODULE_IDENTITY_TRUST_EXPORT_FILE`; bundled compose defaults
to `/app/module-identity/trust.json`) is atomically written at startup and after
each rotation transition. Backends using the reference verifier cache the pinned JWK set when
their verifier is first initialized in each process. A trust-file update alone
does not refresh these caches: restart each affected backend after both the
overlapping and active-only trust document changes.

The reference verifier accepts each assertion once, through a replay store:

- `createMemoryReplayStore()` keeps assertion IDs in the process, up to
  200,000 unexpired ones (about 6,600 requests a second at Admin's 30-second
  assertions). It supports one backend process: a restart forgets the IDs, so
  the verifier rejects every assertion that an earlier run could have accepted:
  those issued up to 5 seconds after the process started, as a sender's clock
  may run that far ahead. Requests are refused for the first 5 seconds after
  each start, longer for a sender whose clock runs behind.
- `createPostgresReplayStore(query, table)` keeps them in the backend's
  PostgreSQL database, so every replica and a restarted process refuse an
  assertion already used. Create its table with `replayTableStatements(table)`
  in the backend's schema setup. While the database cannot be reached the
  verifier throws `ReplayStoreUnavailableError`; answer it with 503, not 401.

Robin Tools uses the PostgreSQL store. Use an in-memory store only for a
single process that may refuse requests for a few seconds after a start.

Synchronise clocks across services. An assertion issued up to 5 seconds in the
future is accepted, but expiry checks allow no leeway. Each retry requires a fresh assertion. Applications must
handle duplicate operations separately.

Signing prevents a leaked proxy secret from forging user identities. It does not
protect against a compromised Admin signer, malicious same-origin module frontend,
or a compromised target backend. Network isolation/TLS remain necessary. An
already minted assertion is not instantly revoked when an account is disabled:
new host requests fail, but an outstanding assertion can survive until expiry.

## Module account directory and lifecycle

Module backends may call these read-only host endpoints using their own
`x-robin-module-secret`, never a forwarded browser cookie or broad host API key:

- `GET /api/module-host/:slug/admins?limit=100&after=<uid>&search=<text>`
- `GET /api/module-host/:slug/admins/:uid`
- `GET /api/module-host/:slug/events?after=<revision>&limit=100`

The module must be installed/entitled and Modules enabled. Directory and lifecycle
capabilities default off, are approved independently in Administration ->
Integrations -> Modules, and are audited. Responses use `Cache-Control: no-store`.
The directory returns only `uid, name, email, role, disabled`; a missing UUID
lookup returns 404. Limits are 1-200; directory search is bounded to 200 characters.
The existing `/api/admins` remains host-admin-only for frontend account management.
Directory-read approval does not grant membership-management privileges.

Events have `revision` (decimal string), `uid`, `kind` (`created`, `updated`,
`deleted`), `disabled`, and `createdAt`. Revisions are committed in order by a
transactional database trigger, including profile edits. Password/login/CIDR-only
changes do not emit directory events. Events contain no email or credentials.
Modules persist `nextCursor` only after applying each batch, tolerate redelivery,
and fetch current records when needed. Retain the decimal cursor as a string,
not a JavaScript number. The feed is retained indefinitely and is backup-covered.

For initial synchronization, consume events from zero, enumerate the current
directory, then catch up the feed from the saved cursor. Paginated listings are
not point-in-time snapshots; periodically reconcile known UUIDs by lookup.
Disable suspends access, not memberships; deletion marks grants orphaned rather
than silently transferring them or destroying audit history. Grant cleanup is a
module responsibility. Events are not an authorization/revocation guarantee.
Database rollback/old backup restoration also requires reconciliation and cursor
reset if the restored feed precedes the saved cursor.

## Module upload policy

Each configured module has saved maximum-body and backend-timeout policies under
Administration -> Integrations -> Modules: default 5 MiB / 30 seconds, adjustable
within 1-64 MiB / 5-120 seconds. Changes apply to subsequent requests. General
`BODY_LIMIT` and frontend proxy defaults do not override these module bounds.

Admin authenticates module requests before the bounded body parser. JSON,
`application/*+json`, text (including CSV/zone files), octet-stream, DNS,
CSV and multipart bodies preserve their exact bytes/content type through the
proxy. Unsupported media types and compressed uploads return 415; oversized
requests return 413, including chunked requests. Redirects are not followed.
Bodyless control requests remain supported.

Forwarding multipart bytes does not parse/store files: the module must implement
its own bounded parser, filename/type validation, row/record limits and import
authorization. Backend limits and infrastructure request deadlines may be lower
than the host policy. Bodies are bounded but buffered for signing, not unlimited
streaming uploads. Large imports should create asynchronous jobs with progress,
idempotency and a separate execution deadline; assertion expiry limits acceptance,
not the duration of an already authorized job.

## Module configuration store

A module can take its settings the way Robin does: from a PostgreSQL table that
Robin Admin writes and the module only reads. A module that does not use the
store keeps its own settings and needs none of this.

**The table.** One per module, in the `public` schema of Robin Admin's database,
named after the module's slug with hyphens as underscores and `_config_store`
added (`example-module` uses `example_module_config_store`). A slug whose name
would be a store Robin Admin keeps for Robin or a fleet service is refused. The
columns are those of Robin's store:

```sql
CREATE TABLE public.example_module_config_store (
    service_id VARCHAR(64) NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_epoch BIGINT NOT NULL DEFAULT FLOOR(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP))::BIGINT,
    sha256 VARCHAR(64) NOT NULL DEFAULT '',
    PRIMARY KEY (service_id, file_name)
);
```

The module's own database provisioning creates the table, makes Robin Admin's
role its owner and grants the module's role `SELECT` and nothing else. Robin
Admin does not create it, and reports a table that is missing.

**Rows.** `service_id` `default` is the base. A row under the module instance's
own service ID is merged on top by the module: objects key by key, any other
value replaced. `file_name` names one settings document. Secrets do not go in
the store; a document refers to them by name.

**The hash names a version.** Robin Admin sets `sha256` on every write.
PostgreSQL does not keep the key order of a JSON document, so a module cannot
compute the same hash from `payload_json` and must not try: it compares hashes
to see that a row changed, and reports the hashes it applied.

**What the module does.** It reads its rows when it starts, on its own timer,
and when asked to reload. It checks the merged document before applying it. A
document it refuses changes nothing: the module keeps the last settings it
applied, also across a restart and while the table cannot be read. When a read
shows that the base row is gone, the module returns to the settings it was
deployed with, also across a restart, and reports no applied hash; a reload
then answers `applied: false` without a `lastError`.

**What the module serves**, below its backend URL, to requests signed as in
[signed module identity](#signed-module-identity):

| Method | Path | Answer |
|--------|------|--------|
| POST | `/api/config/reload` | Read the store now. `{applied, sync}`: `applied` is `true` when the rows in the store are in force |
| GET | `/api/config/sync/status` | The `sync` report: `enabled`, `lastAttemptEpochMillis`, `lastSuccessEpochMillis`, `appliedFiles`, `skippedFiles`, `lastError` when there is one, and per file the row hashes under `store` (held now) and `applied` (in force) |
| GET | `/api/config/schema` | `{files: {<file_name>: <JSON Schema>}}` for the documents the module accepts |

Robin Admin calls only the reload path itself, after each write. The other two
are reached through the module proxy (`/api/modules/:slug/api/config/...`).

**A module's own settings page** can save through these routes when it runs
inside Robin Admin: it reads the row for its hash, sends the write with
`expectedSha256` and Robin Admin's CSRF token, and shows the `reload` part of
the answer. The administrator's Robin Admin session is what authorises the
write, so the module's backend never needs to write the table.

**Writing.** Robin Admin's endpoints are listed under
[module configuration store](api.md#module-configuration-store). Each write names
the hash of the row it replaces and is refused when the row changed in between.
Robin Admin keeps the last 200 writes and deletes of each row, with who made
them, in a table of its own that modules cannot read.

A module with several instances has one backend URL in Robin Admin, so the
reload request reaches one instance; the others apply the rows on their timer.
