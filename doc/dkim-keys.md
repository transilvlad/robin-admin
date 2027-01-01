# DKIM keys

Robin Admin keeps each domain's DKIM private keys in PostgreSQL, encrypted with
`ROBIN_ADMIN_ENCRYPTION_KEY`, and gets them to the signers: Rspamd, Robin, or
both. Manage them under **Fleet -> Rspamd -> DKIM Keys**.

A new key does not sign straight away. It waits, **staged**, until its DNS
record is published and every signer has it, and only then becomes the
**active** key. Until then the current key keeps signing, so creating,
importing or rotating a key never leaves a domain signing with a key that
receivers cannot verify or that a signer does not have.

## A key's life

```mermaid
flowchart LR
  Create["Generate or import"] --> Staged
  Staged -->|"TXT record published and signers have the key"| Active
  Staged -->|"Promote anyway"| Active
  Active -->|"A new key is promoted"| Retired
  Retired -->|"After Retain old days"| Purged["Private key purged"]
  Staged -->|Revoke| Revoked
  Retired -->|Revoke| Revoked
```

### 1. Create

**Generate key** (or **Import key**, for a PEM private key you already have)
stores a new key as **staged**. Selectors are dated: `20260504`, then
`20260504a`, `20260504b`, and so on. A domain has at most one staged key: while
one waits, generating or importing another is refused (`409` from the API).

### 2. Publish its DNS record

The page shows the TXT record to publish at
`<selector>._domainkey.<signing domain>`. Publish it beside the current key's
record; do not replace that one, which still signs.

### 3. Automatic promotion

Robin Admin checks each staged key right after it is created, then every five
minutes (the first run 30 seconds after the server starts). It promotes the key
once both of these hold:

- **DNS:** the TXT record at `<selector>._domainkey.<signing domain>` carries
  the key's public key, as the server's own resolver sees it (5 seconds per
  try, two tries). Any failure to resolve counts as not published yet.
- **Delivery:** every Robin and Rspamd that signs has the key. See
  [Where keys live](#where-keys-live).

Promotion makes the staged key active and retires the previous one in one
transaction. The page lists what a staged key still waits for, and **Check
now** runs both checks at once. Each promotion is audited as
`rspamd.dkim_key_promote`, with `automatic: true` when maintenance did it.

**Promote anyway** promotes a staged key without waiting, after a confirmation
that names what is not confirmed yet. Use it when the server's resolver cannot
see the published record, such as with split-horizon DNS. A Robin that does not
have the key file yet sends that domain's mail without its signature until it
does, counted as `key_missing`, which the
[DKIM signing failures](#signing-failures) alert reports; receivers fail the
signature until the TXT record is visible to them.

### 4. Rotation

With **Auto-rotate** on, a domain whose active key is older than **Rotate
after days** gets a new staged key, which is promoted the same way. A domain
that already has a staged key is not rotated again until that key is promoted
or revoked. **Generate replacement key** rotates by hand.

### 5. Retired keys and purge

A retired key is kept for the domain's **Retain old days** (30 by default),
then its private key is deleted. Signers keep getting it until then, so one
that has not seen the promotion yet can still sign. Keep its TXT record
published until it is purged: mail already signed with it is still being
verified.

**Revoke** stops a staged or retired key at once. A revoked staged key's
private key is purged on the next maintenance run. The active key cannot be
revoked; promote a replacement first.

### Keys from an older release

An older release could keep a key's private key only on disk. Such a key still
shows as active, with a warning that Robin Admin does not hold its private key
and so cannot deliver it. Import the key, or generate a replacement, so every
signer can get it.

## Where keys live

### Rspamd

When `dkim_signing.conf` is managed (see [Administration](management.md#dkim-keys)),
the Rspamd service's config agent writes each enabled domain's active key to
`local.d/dkim/<domain>.<selector>.key`, and `dkim_signing.conf` gets a
`domain { }` block naming it. A promotion reaches Rspamd on the agent's next
sync; until then Rspamd signs with the previous key, which is still published.
A staged key's file goes out too, without being named in `dkim_signing.conf`, and
counts as delivered once the agent reports the current manifest applied in
place. An agent that only stages config does not count, nor does an Rspamd
without a config agent: put the key in place by hand, then **Promote anyway**.
A managed `dkim_signing.conf` with signing off (`enabled = false`, `no` or `off`)
needs no key.

**After upgrading** from a release that did not count Rspamd as a signer, a
staged key can wait where it was promoted at once before: an Rspamd whose managed
`dkim_signing.conf` has signing on but which has no config agent holds it back.
Give that Rspamd a config agent, turn its DKIM signing off if Robin is the one
that signs, or use **Promote anyway**. The key's `delivery.reason` says this, and
the server logs a warning, once for each key and reason, when a key whose DNS
record is published waits for a reason that waiting alone may not clear.

On a host, the agent gives the key files to the `_rspamd` or `rspamd` group with
mode `0640`. With neither group, or no right to set it, a new file stays
readable by every user of the host and the agent logs a warning: set its owner
and mode by hand, and the agent keeps them. A key that other users cannot read, or
that you gave to another group, always keeps its owner, group and mode, in a
container too. The copy it keeps of a key it puts
in a container is its own, `0600`.

When `dkim_signing.conf` is not managed, Robin Admin cannot tell whether Rspamd
signs. If a Robin is known to sign, from its managed configuration or because it
[reads its keys here](#robin-direct-mode), Rspamd is taken for a scanner.
Otherwise Rspamd is the likely signer, and a staged key waits: put the
key in place on Rspamd, point its own `dkim_signing.conf` at it, and **Promote
anyway**.

Over an ssh exec prefix the agent cannot place files, so it cannot deliver
keys.

### Robin, agent mode

A Robin service signs itself when its managed `rspamd.json5` has
`dkimSigning.enabled: true`. When such a service has a config agent, the agent
writes every key Robin may be asked to sign with (the active key, a staged key,
and retired keys until they are purged) to
`/usr/local/robin/cfg/dkim/<signing domain>.<selector>.key`. That is where
Robin's default `keyPath`, `/usr/local/robin/cfg/dkim/$domain.$selector.key`,
reads them with the default `keySource: "file"`; a Robin that sets its own
`keyPath` must point it there. Robin picks the selector with its
`signingQuery`, which reads the active key from Robin Admin's DKIM tables in
the database its `jdbcUrl` names.

Each key file is mode `0600`, owned by the user Robin runs as:

- **On a host**, the `User` and `Group` of Robin's systemd unit (`robin`, or
  the unit named by the agent's Robin log source).
- **In a container**, the image's numeric user (`uid[:gid]`); a container
  that runs as root gets root-owned files.
- `ROBIN_AGENT_ROBIN_KEY_OWNER` (or `ROBIN_AGENT_ROBIN_KEY_OWNER_<SERVICE_ID>`
  for one service) sets the owner when neither tells, as `user[:group]`, or a
  numeric `uid[:gid]` for a container.

When the agent cannot tell who Robin runs as, the apply fails and says so: the
new key is not delivered, the keys already on disk stay as they were, and the
staged key is not promoted.

A staged key counts as delivered to a Robin once its agent reports the current
manifest, the one that carries the key, applied. An agent that only stages
config does not count. The staged key's list on the page names each service still
waiting.

A Robin whose managed configuration signs with key files but that has no config
agent cannot get the key, so a staged key waits. Give the service a config agent,
set `keySource: "robin-admin"`, or put the key in place by hand and **Promote
anyway**.

### Robin, direct mode

When no Robin that signs has a config agent, and no Rspamd signs, a Robin with
`keySource: "robin-admin"` reads the active key for a
domain from Robin Admin as it signs, with
[`GET /api/dkim/signing-key?domain=`](api.md#dkim-signing-key-for-robin) and an
API key that has only the `dkim:read-key` scope. Only the active key is served,
so a staged key counts as delivered as soon as it exists.

Robin Admin must know that such a Robin exists. Either its managed configuration
has signing on with that `keySource`, or an API key whose only scope is `dkim:read-key` was used in the
last 7 days: Robin asks for a key when it signs a message, also for a domain that
has none yet. The key must not be revoked or expired, nor its creator disabled or
no longer an admin.
In the suite, where Robin's configuration is not managed, this use of the
[bootstrap key](#the-suites-bootstrap-key) is the evidence.

With neither, and no Rspamd that signs, nothing shows that a staged key would be
used, so it waits. On a new install, or after 7 days without outgoing mail, it is
promoted at the next check after Robin sends a message. Otherwise turn signing on
in a managed Robin or Rspamd configuration, or use **Promote anyway**. The
`delivery.reason` field of the
[selector list](api.md) says what is missing.

Set these in Robin's `rspamd.json5`:

```json5
dkimSigning: {
  enabled: true,
  keySource: "robin-admin",
  robinAdmin: {
    url: "http://admin-backend:3001",            // Robin Admin's own address; Robin follows no redirects
    apiKeyFile: "/run/secrets/robin_admin_dkim_api_key",
    // timeoutMillis: 5000, cacheSeconds: 60, staleSeconds: 86400
  }
}
```

Robin keeps each answer in memory for `cacheSeconds`, so it signs with a
promoted key within a minute, and never writes a key to disk. While Robin
Admin is down, slow or failing, Robin signs with its last answer for the domain
for up to `staleSeconds` (a day), and defers only the mail of a domain it has no
answer for, counted as `lookup_failed`. See Robin's
[keys from Robin Admin](https://github.com/transilvlad/robin/blob/master/doc/features/rspamd.md#keys-from-robin-admin).

Create the API key under **Administration -> Access**, choosing only the
`dkim:read-key` scope. Each read is audited as `dkim.signing_key_read`, at most
once an hour for each key, domain and selector; the private key is never
logged.

### The suite's bootstrap key

In the suite, Robin Admin makes Robin's API key itself. The suite compose files
mount the suite secret `robin_admin_dkim_api_key`, and no other, read-only at
`/run/secrets/robin_admin_dkim_api_key`, the path Robin reads it at too, and
set `ROBIN_DKIM_API_KEY_FILE` to it. On every start, Robin Admin reads that
file and keeps one API key matching it, named **Robin DKIM key reader
(bootstrap)**, with only the `dkim:read-key` scope and no expiry:

- A changed file replaces the key: the old one is revoked. While the audit log
  can't be written, Robin Admin refuses that change: the old key stays valid
  and the new one is refused until the next start that can write it, so a Robin
  that already holds the new token gets no signing keys until then.
- A missing, unreadable, or too short (under 32 characters) file is logged as a
  warning and changes nothing, so a key Robin already uses keeps working.
- Unset, nothing is done.

The file is found next to the suite's logs, at
`${SUITE_LOG_MOUNT}/../.suite/secrets/robin_admin_dkim_api_key`; set
`ROBIN_DKIM_API_KEY_MOUNT` to the absolute path of another. Robin's
`.suite/init-secrets.sh` makes it (64 hexadecimal characters, mode `0600`,
owned by the user who runs the script, uid 1000 in a usual install, which is
the Robin Admin container's user).

**The file must exist before `docker compose up`.** The bind does not create a
missing source: a Docker Engine on Linux refuses to start Robin Admin with
`bind source path does not exist`. Docker Desktop instead creates an empty,
root-owned directory in its place; Robin Admin then logs that the file is a
directory, made by Docker, and makes no key, and `init-secrets.sh` refuses to
run until the directory is removed. To recover, remove that directory, run
`init-secrets.sh`, and recreate Robin Admin.

## Signing failures

Each domain on the page shows how many messages Robin signed, and failed to
sign, over the last 24 hours, with the failure reasons. The numbers come from
Robin's `robin_dkim_signed_total{domain}` and
`robin_dkim_signing_failures_total{domain,reason}` counters, summed across
every enabled Robin. What happens to the message depends on the reason, and so
does the domain Robin counts it under:

| Reason | Shown as | Counted under | The message |
|--------|----------|---------------|-------------|
| `key_missing` | key missing or invalid | the signing domain | Sent without that signature, logged at ERROR |
| `key_unauthorized` | API key refused | the domain (sender) | Sent without the domain's signatures: Robin Admin refused Robin's API key |
| `signer_failed` | signer failed | the signing domain | Deferred: the sender retries it |
| `lookup_failed` | key lookup failed | the domain (sender) | Deferred: the signing lookup's database, or Robin Admin with no recent answer for the domain, did not answer |

Signed messages are counted under the signing domain. The numbers show
**unknown**, not zero, when no Robin reported them: a Robin too old to export
them, or one that has not signed for the domain in that time.

The **DKIM signing failures** [alert](alerting.md#alert-types) fires for a
Robin that failed to sign mail for an enabled domain over the last 15 minutes.
A `key_missing` or `key_unauthorized` failure means mail is going out unsigned
and may fail the domain's DMARC policy; a `signer_failed` or `lookup_failed`
failure means mail is waiting.

## Upgrading

- Active keys stay active. Keys created by an older release that Robin Admin
  does not hold show a warning; import them.
- Robin Admin no longer uses the `private_key_relpath` column; the upgrade
  drops it.
- A Robin that signs itself reads its keys either from
  `/usr/local/robin/cfg/dkim/$domain.$selector.key` (agent mode), Robin's
  default `keyPath` in the release that reads keys from Robin Admin, or from
  Robin Admin with `keySource: "robin-admin"` (direct mode). One that sets
  `keyPath` elsewhere keeps reading its old key files, which no longer get new
  keys, and sends mail without a signature it has no key for, counted as
  `key_missing`.
- In the suite, run Robin's `.suite/init-secrets.sh` again before
  `docker compose up`, so that `.suite/secrets/robin_admin_dkim_api_key` exists:
  Robin Admin mounts that file (see
  [The suite's bootstrap key](#the-suites-bootstrap-key)).
- Auto-rotation no longer switches signing to a key before its DNS record is
  published and its signers have it.
