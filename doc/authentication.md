# Authentication

## Model

Robin Admin uses **server-side sessions** backed by PostgreSQL.

Login flow:

1. User submits email and password
2. Server validates the admin record
3. Password is verified with bcrypt
4. The server regenerates the session ID
5. A session is written to the PostgreSQL-backed session store
6. The browser receives the `robin.admin.sid` cookie
7. Subsequent browser requests use that cookie automatically
8. Unsafe browser writes include an `X-CSRF-Token` header

## Session storage

- Session middleware: `express-session`
- Store: `connect-pg-simple`
- Cookie name: `robin.admin.sid`
- Persistence: survives normal server restarts because the session data lives in PostgreSQL
- Policy: idle and absolute session lifetime are configurable in **Administration -> Security**

```mermaid
sequenceDiagram
  participant Browser
  participant API as Robin Admin API
  participant SessionDB as PostgreSQL session table

  Browser->>API: POST /api/auth/login
  API->>SessionDB: create session
  API-->>Browser: Set-Cookie robin.admin.sid
  Browser->>API: GET /api/auth/me
  API->>SessionDB: resolve session
  API-->>Browser: current admin
```

## Password security

- Passwords are hashed with bcrypt
- Minimum password length is enforced during first-admin setup and password changes
- Passwords are never stored in plain text
- Public self-service recovery sends a one-time email token that expires after
  30 minutes and is stored only as a hash.
- Token consumption, password replacement and session revocation are one
  database transaction. Concurrent requests cannot reuse the same token.
- Recovery emails use the configured `ROBIN_ADMIN_PUBLIC_URL`; they never build
  links from the inbound `Host` header.

### Local administrator password reset

Run the reset command on the Robin Admin host with database access. Supply the password through standard input (preferred) or the `ROBIN_ADMIN_NEW_PASSWORD` environment variable; it is never accepted as a command-line argument.

```bash
printf '%s\n' 'NewStrongPassword1' | npm --prefix server run admin:reset-password -- --email admin@example.com
```

The command applies the normal password policy, uses the existing bcrypt helper, invalidates active sessions and any active recovery tokens, and writes an audit entry.

Add `--clear-approvals` for a user who lost their Robin Beacon devices while sign-in approval is on. It also revokes the user's devices and lets them sign in and add one new device without approval for the next hour.

### Sign-in approval in Robin Beacon

Under **Administration → Security → Robin Beacon**, **Approve Robin Admin sign-ins in Beacon** can be set to:

- **Off** (default).
- **From unknown addresses**: sign-ins from a manual known address or one of the user's own current Beacon addresses need only the password.
- **Always**.

After a correct password the sign-in page shows a number, and the user types it in the Robin Beacon dialog within 2 minutes. Until then the session can only wait for the approval; every other route refuses it. An approved sign-in starts a new session. A denial, a report or an expired request counts as a failed login for login protection, and three refusals pause further prompts for 15 minutes.

Users without a Beacon that answers approvals sign in with the password alone, unless **Require Robin Beacon to sign in** is on. A user whose Beacon is only offline (seen in the last 30 days) still has to approve, so a stolen password doesn't work while their devices sleep. Disabling a user or resetting their password also ends a sign-in waiting for approval.

While approval is on, adding a Beacon device needs approval too: a new device is approved on one the user already has. A user's first device must be added from a known address. An administrator can let another user sign in and add one device without approval for an hour with the radio icon in **Administration → Access**, which is audited; adding the device ends the allowance.

## Health checks

- `GET /health/live` checks that the process is serving requests.
- `GET /health/ready` checks PostgreSQL and returns HTTP 503 while unavailable.

## Brute-force protection

Robin Admin stores login attempts in PostgreSQL and can lock accounts or IPs after repeated failures.

Configurable settings:

- Enable or disable persistent login protection
- Attempts per account
- Attempts per IP
- Lockout duration
- Manual lockout clearing for one email or all active lockouts

An account's failed attempts are counted, and the account locked, per client IP
address: someone guessing from one address cannot lock its owner out from
another. The IP threshold counts an address's failures over all accounts and
locks the address for every account. An IPv6 address counts as its /64 network
here and in the request rate limits, as one host can use every address in its
own.

Guesses spread over many addresses reach neither limit. Once an account has five
times its attempt limit in failures from all addresses together within the
window, every further sign-in to it waits 5 seconds before the password is
checked, except from an address the account signed in from in the last 30 days.
This never locks the account. Robin Admin logs a warning when it starts.

Account and IP lock thresholds are configured separately. Lockout duration also
defines the failed-attempt counting window.

Failed logins and lockouts are written to the audit log. Which changes are refused when their audit entry can't be written is described in [Audit log](management.md#when-an-entry-cant-be-written). Login errors intentionally avoid distinguishing disabled accounts from bad credentials.

## Login and logout

### Login

- `POST /api/auth/login`
- Returns the authenticated admin in `data`
- Establishes the server-side session
- Returns a CSRF token for browser writes

### Logout

- `POST /api/auth/logout`
- Destroys the current session. A request still running then does not bring it back; the same holds for sessions ended by a password change, disabling or deleting the account
- Clears the session cookie

## Session checks

- `GET /api/auth/me` returns the current admin when the session is valid
- `GET /api/auth/csrf` returns the current session CSRF token
- The client uses this endpoint on initial load to restore auth state

## CSRF protection

Session-cookie authenticated writes require:

```text
X-CSRF-Token: <token from login or /api/auth/csrf>
```

CSRF checks apply to `POST`, `PUT`, `PATCH`, and `DELETE` requests made with the browser session cookie. Bearer API-key requests and report ingestion shared-secret requests do not use CSRF tokens.

The setting can be controlled from **Administration -> Security**.

## Automation API keys

Automations should use scoped API keys instead of browser sessions.

API keys:

- Are created and revoked from **Administration -> Access**
- Are stored only as SHA-256 hashes
- Are shown only once at creation
- Have a role ceiling: `viewer`, `editor`, or `admin`
- Have explicit scopes such as `metrics:read`, `queue:write`, `reports:ingest`, or `admin:*`
- Can expire
- Can be restricted to CIDR allowlists
- Track last-used time and IP address

Use API keys with:

```text
Authorization: Bearer <api-key>
```

Representative scopes:

| Scope | Purpose |
|-------|---------|
| `metrics:read` | Metrics and dashboard reads |
| `users:read` / `users:write` | Mailbox reads or writes |
| `aliases:read` / `aliases:write` | Alias reads or writes |
| `queue:read` / `queue:write` | Queue inspection and actions |
| `reporting:read` / `reporting:write` | Reporting intelligence reads and actions |
| `reports:read` | Raw report reads |
| `reports:ingest` | DMARC, TLSRPT, and forensic report ingestion, and spam and ham reports that train Rspamd |
| `telemetry:read` / `telemetry:write` / `telemetry:manage` | Telemetry reads, metric ingestion, and dashboard, alert rule and alert issue changes |
| `admin:*` | Admin-only settings and management APIs |

A key stops working while the administrator who created it is disabled, and is
revoked when that administrator is deleted. The answers to both requests name
the keys in `affectedApiKeys`. Create keys for long-lived automations from an
account that stays.

A key never does more than its creator may do now. When the administrator who
created it is demoted, the key keeps working with the lower of the two roles, and
gets its own role back if they are promoted again. Some scopes let a key do what
no signed-in user can, so only an admin's key has them: `approvals:request`,
`dkim:read-key`, `logs:write`, `module-alerts:publish`, `reports:ingest` and
`telemetry:write`, also through `*`. A key whose creator is no longer an admin is
refused there, and the refusal says so: `API key scope <scope> is withheld: the
administrator who created this key is no longer an admin`, where a key that was
never given the scope is told `API key scope required: <scope>`. The scopes stay
on the key, and work again when its creator is an admin again. The answer to the
demotion names the keys in `limitedApiKeys`, and
`GET /api/api-keys` gives such a key `limitedToRole`; the page marks it **Limited
to viewer** or **editor**.

**Before upgrading**, check whether an administrator who was demoted earlier made
keys that are still used, above all the one Robin reads its DKIM keys with or one
that sends in reports, logs or metrics. Replace those with keys made by an admin.

A key can create other keys when it has the `admin` role and `admin:*` or `*`, but
never one with more rights than its own. The request is refused with `403` when the
new key would have:

- a scope the key does not have: `admin:*` alone cannot give `*` or `users:read`
- `approvals:request` or `module-alerts:publish`, unless the key has that scope by
  name
- addresses outside the key's own CIDR allowlist, or no allowlist when it has one
- approval settings wider than its own

The new key belongs to the administrator who created the first one, so it stops, is
limited and is revoked with it.

A key without a recorded creator, such as one an older release made through
another API key or one whose creator was deleted by an older release, stops for
neither, and has no creator's role to be limited to. A key made with such a key has
none either. `GET
/api/api-keys` marks the usable ones with `ownerless: true`: check whether each
is still needed, and replace or revoke it. The suite's own DKIM reader key is
not marked.

A key is refused on any path that has no scope, whatever its scopes.

API keys still pass through role checks. For example, a key with an admin-only scope also needs an `admin` role ceiling for admin routes.

## IP restrictions

Robin Admin can enforce server-side CIDR restrictions:

- Global IP allowlist for all API access
- Per-administrator CIDR restrictions that further narrow browser-session access
- Per-API-key CIDR allowlists
- Ingestion source CIDR allowlist
- Trusted proxy CIDRs

Robin Admin only trusts `X-Forwarded-For` from a direct peer that is a reverse
proxy it was told about: one that `TRUSTED_PROXY_HOST` names (the Compose layouts
name the bundled gateway), one in the trusted proxy CIDRs, or loopback. Otherwise
it uses the direct socket IP, so behind an unknown proxy every client shares the
proxy's address, and with it rate limits, lockouts, jails and allowlists. Robin
Admin logs a warning, at most every ten minutes, when `X-Forwarded-For` arrives
from a peer it does not trust.

The names in `TRUSTED_PROXY_HOST` are looked up at start and every 5 seconds
after. A name that stops resolving keeps its last addresses, and is logged once.
Set `TRUSTED_PROXY_HOST=` (empty) in `.env` to trust no proxy by name.

### Upgrading: allowlists now see the real client

Releases up to 1.8.0 did not trust the bundled gateway by themselves, so behind
it every client had the gateway's address. Now the real client address is
checked. An allowlist that holds only the gateway's or Docker's range then
refuses everybody.

**Before upgrading**, add the ranges your clients really connect from to:

- the global IP allowlist
- each administrator's CIDRs
- each API key's CIDRs, and the ingestion source CIDRs

Keep the old ranges until the upgrade works, then remove them.

If you are locked out:

1. Set `TRUSTED_PROXY_HOST=` (present, but empty) in `.env` and run
   `docker compose up -d suite-admin` with the `-f` files of your layout. Clients
   have the gateway's address again, which the old allowlists accept. This works
   unless the gateway is also in the trusted proxy CIDRs.
2. Sign in and add the real client ranges to the lists above.
3. Remove the `TRUSTED_PROXY_HOST=` line and run the same command again.

When you publish Robin Admin through another proxy in front of the bundled
gateway, the gateway reports that proxy as the client unless its Caddyfile
trusts it (`trusted_proxies`). Docker Desktop's port publishing can also replace
the client's address before the gateway sees it.

Global, trusted-proxy, and ingestion CIDR lists reject invalid entries when saved.

Administrator CIDRs are additive only: if both a global allowlist and per-admin CIDRs are configured, the request IP must satisfy both.

Browser-session idle timeout accepts 5-1440 minutes. Absolute lifetime accepts
5-10080 minutes and must be at least the idle timeout. CSRF protection applies
to cookie-authenticated unsafe methods; API-key requests are exempt.

## Changing your own login email

`PUT /api/profile` needs `currentPassword` when it changes the email address,
since password recovery goes to that address. The old address is sent a notice.

A new password or login email, or disabling the account, also ends every unused
password recovery link of the account.

## First admin setup

First-time setup is separate from login:

- `GET /api/setup/status`
- `POST /api/setup`

The setup wizard requires the setup ID logged by the server at startup. While
setup is pending, the same ID is also written to `SETUP_ID_FILE` (default
`/tmp/robin-admin-setup-id`) with `0600` permissions so a root user can retrieve
it without exposing it through the API.

## Bot ingestion endpoints

These endpoints do not require a browser admin session, but ingestion authentication is enabled by default:

- `POST /api/dmarc/reports`
- `POST /api/tlsrpt/reports`
- `POST /api/forensic/reports`
- `POST /api/rspamd/reports/learnspam` and `POST /api/rspamd/reports/learnham` (mail that users
  report as spam or as wrongly marked spam)

Robin's suite needs no access method set by hand: it mounts a generated key that Robin Admin
accepts with the `reports:ingest` scope (`ROBIN_INGEST_API_KEY_FILE`), and its bots send it.

Turning **Report ingestion authentication** off opens the three report endpoints to every source.
It does not open `learnspam` and `learnham`, which train the spam filter: they always need one of
the access methods below.

Accepted access methods:

1. Source IP matches **Administration -> Reporting -> Report ingestion -> Trusted ingestion source CIDRs**
2. `Authorization: Bearer <api-key>` with the `reports:ingest` scope
3. `X-Robin-Admin-Ingest-Secret: <shared-secret>` configured in **Administration -> Reporting -> Report ingestion**

No CIDR is trusted by default: the trusted-ingestion-CIDR list starts empty, so every producer must authenticate via an API key or shared secret until an operator explicitly opts a network in. For a co-located deployment where local Robin MTA/bot containers should post without extra secret distribution, add a starter list under **Administration -> Reporting -> Report ingestion -> Trusted ingestion source CIDRs**:

```text
127.0.0.0/8
::1/128
10.0.0.0/8
172.16.0.0/12
192.168.0.0/16
fc00::/7
```

These cover entire private address spaces, so only add them when the admin API is not reachable from broader private networks than the intended report producers; narrow the list otherwise.
