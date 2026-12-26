/**
 * Security policy persistence: login attempts and scoped API keys.
 */

import crypto from 'crypto';
import { ipKeyGenerator } from 'express-rate-limit';
import ipaddr from 'ipaddr.js';
import type { PoolClient } from 'pg';
import { query } from '../connection.js';
import { inTransaction, type WithinChange } from '../transaction.js';
import { createAuditEntry } from './audit.js';
import type { AdminRole } from '../../types/index.js';

export interface ApiKeyRecord {
  id: number;
  name: string;
  keyPrefix: string;
  role: AdminRole;
  scopes: string[];
  allowedCidrs: string[];
  createdBy: number | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  /** Approval requests may be approved at once from the user's current Beacon address. */
  approvalSkipKnownAddress: boolean;
  /** Admin uids the key may send approval requests to; empty means any active user. */
  approvalUsers: string[];
  /** Usable, though no administrator is recorded as its creator: disabling or deleting one does not stop it. */
  ownerless?: boolean;
  /** Usable, but held to this role: the administrator who created it is no longer an admin. */
  limitedToRole?: AdminRole;
}

export interface ApiKeyWithHash extends ApiKeyRecord {
  keyHash: string;
  /** The admin who created the key is disabled; the key is refused until they are enabled again. */
  creatorDisabled?: boolean;
  /** The current role of the admin who created the key, which the key never exceeds; null without one. */
  creatorRole?: AdminRole | null;
}

export interface IpJailEntry {
  id: number;
  cidr: string;
  reason: string | null;
  createdBy: number | null;
  createdAt: Date;
  expiresAt: Date | null;
  liftedAt: Date | null;
  liftedBy: number | null;
}

interface ApiKeyRow {
  id: number;
  name: string;
  key_prefix: string;
  key_hash: string;
  role: AdminRole;
  scopes: string[];
  allowed_cidrs: string[];
  created_by: number | null;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  last_used_ip: string | null;
  approval_skip_known: boolean;
  approval_users: string[];
}

interface IpJailRow {
  id: number;
  cidr: string;
  reason: string | null;
  created_by: number | null;
  created_at: Date;
  expires_at: Date | null;
  lifted_at: Date | null;
  lifted_by: number | null;
}

function mapApiKey(row: ApiKeyRow): ApiKeyWithHash {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    keyHash: row.key_hash,
    role: row.role,
    scopes: row.scopes ?? [],
    allowedCidrs: row.allowed_cidrs ?? [],
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    lastUsedIp: row.last_used_ip,
    approvalSkipKnownAddress: row.approval_skip_known,
    approvalUsers: row.approval_users ?? [],
  };
}

function mapIpJail(row: IpJailRow): IpJailEntry {
  return {
    id: row.id,
    cidr: row.cidr,
    reason: row.reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    liftedAt: row.lifted_at,
    liftedBy: row.lifted_by,
  };
}

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

export function generateApiKey(): { plainText: string; prefix: string; hash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const plainText = `ra_${token}`;
  return {
    plainText,
    prefix: plainText.slice(0, 12),
    hash: hashSecret(plainText),
  };
}

export async function listApiKeys(): Promise<ApiKeyRecord[]> {
  const result = await query<ApiKeyRow & { creator_role: AdminRole | null }>(`
    SELECT id, name, key_prefix, key_hash, role, scopes, allowed_cidrs, created_by,
           created_at, expires_at, revoked_at, last_used_at, last_used_ip,
           approval_skip_known, approval_users::text[],
           (SELECT a.role FROM admins a WHERE a.id = created_by) AS creator_role
    FROM admin_api_keys
    ORDER BY created_at DESC
  `);
  return result.rows.map((row) => {
    const { keyHash: _keyHash, ...safe } = mapApiKey(row);
    const usable = !safe.revokedAt && (!safe.expiresAt || safe.expiresAt > new Date());
    // A key an install provisions from a file never had a creator.
    return {
      ...safe,
      ownerless: usable && safe.createdBy === null && !safe.keyPrefix.startsWith('boot_'),
      ...(usable && row.creator_role && row.creator_role !== 'admin' && { limitedToRole: row.creator_role }),
    };
  });
}

export async function createApiKey(data: {
  name: string;
  role: AdminRole;
  scopes: string[];
  allowedCidrs: string[];
  createdBy: number | null;
  expiresAt: Date | null;
  approvalSkipKnownAddress?: boolean;
  approvalUsers?: string[];
}, within?: WithinChange<ApiKeyRecord>): Promise<{ key: ApiKeyRecord; plainText: string }> {
  const generated = generateApiKey();
  return inTransaction(async (client) => {
    const result = await client.query<ApiKeyRow>(
      `INSERT INTO admin_api_keys
         (name, key_prefix, key_hash, role, scopes, allowed_cidrs, created_by, expires_at, approval_skip_known, approval_users)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, name, key_prefix, key_hash, role, scopes, allowed_cidrs, created_by,
                 created_at, expires_at, revoked_at, last_used_at, last_used_ip,
                 approval_skip_known, approval_users::text[]`,
      [
        data.name,
        generated.prefix,
        generated.hash,
        data.role,
        data.scopes,
        data.allowedCidrs,
        data.createdBy,
        data.expiresAt,
        data.approvalSkipKnownAddress ?? false,
        data.approvalUsers ?? [],
      ]
    );
    const { keyHash: _keyHash, ...key } = mapApiKey(result.rows[0]);
    await within?.(client, key);
    return { key, plainText: generated.plainText };
  });
}

export async function adminUidsByEmail(emails: string[]): Promise<Array<{ uid: string; email: string }>> {
  if (!emails.length) return [];
  const result = await query<{ uid: string; email: string }>(
    'SELECT uid::text, lower(email) AS email FROM admins WHERE lower(email) = ANY($1::text[])', [emails]);
  return result.rows;
}

/**
 * Keep one API key that an install provisions from a file (no admin creates
 * it): the key named `name` with no creator holds `token`, with these role and
 * scopes, and no other such key is left usable. Its prefix comes from the
 * token's hash, so no part of the token is stored. Replicas starting together
 * take turns.
 */
export async function provisionApiKey(data: {
  name: string;
  token: string;
  role: AdminRole;
  scopes: string[];
}): Promise<'created' | 'updated' | 'unchanged'> {
  const hash = hashSecret(data.token);
  return inTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`admin_api_keys:${data.name}`]);
    const existing = await client.query<{ id: number; key_hash: string; role: AdminRole; scopes: string[]; revoked_at: Date | null; created_by: number | null; name: string }>(
      `SELECT id, key_hash, role, scopes, revoked_at, created_by, name
       FROM admin_api_keys
       WHERE (name = $1 AND created_by IS NULL) OR key_hash = $2`,
      [data.name, hash]
    );
    const match = existing.rows.find((row) => row.key_hash === hash);
    if (match && (match.created_by !== null || match.name !== data.name)) {
      throw new Error('the token is already the key of another API key');
    }
    const others = existing.rows.filter((row) => row !== match && row.revoked_at === null).map((row) => row.id);
    if (others.length > 0) {
      await client.query('UPDATE admin_api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])', [others]);
    }
    // No admin did this. Like every key that is given, it is not stored without its audit entry.
    const audit = (action: string, id: number) => createAuditEntry(null, action, 'api-key', String(id), null,
      { name: data.name, role: data.role, scopes: data.scopes, provisioned: true }, null, client);
    let outcome: 'created' | 'updated' | 'unchanged';
    if (!match) {
      const created = await client.query<{ id: number }>(
        `INSERT INTO admin_api_keys (name, key_prefix, key_hash, role, scopes, allowed_cidrs, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, '{}', NULL, NULL) RETURNING id`,
        [data.name, `boot_${hash.slice(0, 12)}`, hash, data.role, data.scopes]
      );
      await audit('api_key.create', created.rows[0].id);
      outcome = 'created';
    } else if (match.revoked_at !== null || match.role !== data.role
      || [...match.scopes].sort().join(',') !== [...data.scopes].sort().join(',')) {
      await client.query(
        'UPDATE admin_api_keys SET revoked_at = NULL, expires_at = NULL, role = $2, scopes = $3 WHERE id = $1',
        [match.id, data.role, data.scopes]
      );
      await audit('api_key.update', match.id);
      outcome = 'updated';
    } else {
      outcome = others.length > 0 ? 'updated' : 'unchanged';
    }
    return outcome;
  });
}

export async function getApiKeyByToken(token: string): Promise<ApiKeyWithHash | null> {
  const result = await query<ApiKeyRow & { creator_disabled: boolean; creator_role: AdminRole | null }>(
    `SELECT id, name, key_prefix, key_hash, role, scopes, allowed_cidrs, created_by,
            created_at, expires_at, revoked_at, last_used_at, last_used_ip,
           approval_skip_known, approval_users::text[],
           EXISTS (SELECT 1 FROM admins a WHERE a.id = created_by AND a.disabled) AS creator_disabled,
           (SELECT a.role FROM admins a WHERE a.id = created_by) AS creator_role
     FROM admin_api_keys
     WHERE key_hash = $1`,
    [hashSecret(token)]
  );
  const row = result.rows[0];
  return row ? { ...mapApiKey(row), creatorDisabled: row.creator_disabled, creatorRole: row.creator_role } : null;
}

/** How long a read of a DKIM signing key shows that a Robin signs with the keys kept here. */
export const DKIM_KEY_READER_EVIDENCE_DAYS = 7;

/**
 * Whether a usable API key that can do nothing but read DKIM signing keys was
 * used lately. Robin asks for a key when it signs a message, also for a domain
 * that has none yet.
 */
export async function dkimKeyReaderUsedRecently(): Promise<boolean> {
  const result = await query<{ used: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM admin_api_keys k
       WHERE scopes = ARRAY['dkim:read-key'] AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
         AND last_used_at > CURRENT_TIMESTAMP - ($1::int * INTERVAL '1 day')
         AND NOT EXISTS (SELECT 1 FROM admins a WHERE a.id = k.created_by AND (a.disabled OR a.role <> 'admin'))
     ) AS used`,
    [DKIM_KEY_READER_EVIDENCE_DAYS]
  );
  return result.rows[0]?.used ?? false;
}

/** The names of an admin's API keys that would work if the admin were enabled. */
export async function listUsableApiKeyNames(createdBy: number, client?: PoolClient): Promise<string[]> {
  const run: typeof query = client ? client.query.bind(client) : query;
  const result = await run<{ name: string }>(
    `SELECT name FROM admin_api_keys
     WHERE created_by = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
     ORDER BY name`,
    [createdBy]
  );
  return result.rows.map((row) => row.name);
}

export async function touchApiKey(id: number, ipAddress: string): Promise<void> {
  await query(
    `UPDATE admin_api_keys
     SET last_used_at = CURRENT_TIMESTAMP, last_used_ip = $2
     WHERE id = $1`,
    [id, ipAddress]
  );
}

export async function revokeApiKey(id: number): Promise<boolean> {
  const result = await query(
    `UPDATE admin_api_keys
     SET revoked_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND revoked_at IS NULL`,
    [id]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function deleteApiKey(id: number): Promise<boolean> {
  const result = await query(`DELETE FROM admin_api_keys WHERE id = $1`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function listIpJailEntries(includeInactive = false): Promise<IpJailEntry[]> {
  const result = await query<IpJailRow>(
    includeInactive
      ? `SELECT id, cidr, reason, created_by, created_at, expires_at, lifted_at, lifted_by
         FROM admin_ip_jail
         ORDER BY created_at DESC`
      : `SELECT id, cidr, reason, created_by, created_at, expires_at, lifted_at, lifted_by
         FROM admin_ip_jail
         WHERE lifted_at IS NULL
           AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
         ORDER BY created_at DESC`
  );
  return result.rows.map(mapIpJail);
}

export async function createIpJailEntry(data: {
  cidr: string;
  reason?: string;
  createdBy: number | null;
  expiresAt: Date | null;
}): Promise<IpJailEntry> {
  const result = await query<IpJailRow>(
    `INSERT INTO admin_ip_jail (cidr, reason, created_by, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id, cidr, reason, created_by, created_at, expires_at, lifted_at, lifted_by`,
    [data.cidr, data.reason ?? null, data.createdBy, data.expiresAt]
  );
  return mapIpJail(result.rows[0]);
}

export async function liftIpJailEntry(id: number, liftedBy: number | null): Promise<boolean> {
  const result = await query(
    `UPDATE admin_ip_jail
     SET lifted_at = CURRENT_TIMESTAMP, lifted_by = $2
     WHERE id = $1 AND lifted_at IS NULL`,
    [id, liftedBy]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function updateIpJailExpiry(id: number, expiresAt: Date | null): Promise<boolean> {
  const result = await query(
    `UPDATE admin_ip_jail
     SET expires_at = $2
     WHERE id = $1`,
    [id, expiresAt]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function findActiveIpJailMatch(ipAddress: string): Promise<IpJailEntry | null> {
  const result = await query<IpJailRow>(
    `SELECT id, cidr, reason, created_by, created_at, expires_at, lifted_at, lifted_by
     FROM admin_ip_jail
     WHERE lifted_at IS NULL
       AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
     ORDER BY created_at DESC`
  );
  for (const row of result.rows) {
    try {
      const parsedIp = ipaddr.parse(ipAddress.startsWith('::ffff:') ? ipAddress.slice(7) : ipAddress);
      if (row.cidr.includes('/')) {
        const [range, bits] = ipaddr.parseCIDR(row.cidr);
        if (parsedIp.kind() === range.kind() && parsedIp.match(range, bits)) {
          return mapIpJail(row);
        }
      } else {
        const parsedCidrIp = ipaddr.parse(row.cidr);
        if (parsedIp.toNormalizedString() === parsedCidrIp.toNormalizedString()) {
          return mapIpJail(row);
        }
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * What failures and rate limits are counted by: an IPv4 address, or an IPv6
 * address's /64, as one host can use any address in its own.
 */
export function addressKey(ipAddress: string): string {
  return ipKeyGenerator(ipAddress, 64);
}

export async function recordLoginAttempt(data: {
  email?: string;
  ipAddress: string;
  userAgent?: string;
  success: boolean;
  failureReason?: string;
  lockedUntil?: Date | null;
  /** The lock covers every account from this address, not only this one. */
  locksIp?: boolean;
}): Promise<void> {
  await query(
    `INSERT INTO admin_login_attempts
       (email, ip_address, user_agent, success, failure_reason, locked_until, locks_ip, ip_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      data.email?.toLowerCase() ?? null,
      data.ipAddress,
      data.userAgent ?? null,
      data.success,
      data.failureReason ?? null,
      data.lockedUntil ?? null,
      data.locksIp ?? false,
      addressKey(data.ipAddress),
    ]
  );
}

/**
 * The lock on this address for this account, or for every account. An account
 * is never locked for every address: anyone who knows its email could then keep
 * its owner out.
 */
export async function getActiveLoginLock(email: string, ipAddress: string): Promise<{ until: Date; locksIp: boolean } | null> {
  const result = await query<{ locked_until: Date; locks_ip: boolean }>(
    `SELECT locked_until, locks_ip
     FROM admin_login_attempts
     WHERE locked_until IS NOT NULL
       AND locked_until > CURRENT_TIMESTAMP
       AND COALESCE(ip_key, ip_address) = $2
       AND (locks_ip OR email = $1)
     ORDER BY locks_ip DESC, locked_until DESC
     LIMIT 1`,
    [email.toLowerCase(), addressKey(ipAddress)]
  );
  return result.rows[0] ? { until: result.rows[0].locked_until, locksIp: result.rows[0].locks_ip } : null;
}

export async function countRecentFailedLogins(data: {
  email: string;
  ipAddress: string;
  windowMinutes: number;
}): Promise<{ byEmail: number; byIp: number }> {
  const result = await query<{ by_email: string; by_ip: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE email = $1 AND COALESCE(ip_key, ip_address) = $2) AS by_email,
       COUNT(*) FILTER (WHERE COALESCE(ip_key, ip_address) = $2) AS by_ip
     FROM admin_login_attempts
     WHERE success = false AND (email = $1 OR COALESCE(ip_key, ip_address) = $2)
       AND created_at >= CURRENT_TIMESTAMP - ($3::int * INTERVAL '1 minute')`,
    [data.email.toLowerCase(), addressKey(data.ipAddress), data.windowMinutes]
  );
  return {
    byEmail: parseInt(result.rows[0]?.by_email ?? '0', 10),
    byIp: parseInt(result.rows[0]?.by_ip ?? '0', 10),
  };
}

/**
 * Wrong passwords given for an account lately from every address together, and
 * whether the account signed in from this address in the last 30 days.
 */
export async function getAccountLoginPressure(data: {
  email: string;
  ipAddress: string;
  windowMinutes: number;
}): Promise<{ failures: number; knownAddress: boolean }> {
  const result = await query<{ failures: string; known: boolean }>(
    `SELECT
       (SELECT COUNT(*) FROM admin_login_attempts
        WHERE email = $1 AND success = false AND failure_reason IS DISTINCT FROM 'locked'
          AND created_at >= CURRENT_TIMESTAMP - ($3::int * INTERVAL '1 minute')) AS failures,
       EXISTS (SELECT 1 FROM admin_login_attempts
        WHERE email = $1 AND success AND COALESCE(ip_key, ip_address) = $2
          AND created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days') AS known`,
    [data.email.toLowerCase(), addressKey(data.ipAddress), data.windowMinutes]
  );
  return { failures: parseInt(result.rows[0]?.failures ?? '0', 10), knownAddress: result.rows[0]?.known ?? false };
}

export async function clearLoginLocks(email?: string): Promise<number> {
  const result = await query(
    email
      ? `UPDATE admin_login_attempts SET locked_until = NULL WHERE email = $1 AND locked_until IS NOT NULL`
      : `UPDATE admin_login_attempts SET locked_until = NULL WHERE locked_until IS NOT NULL`,
    email ? [email.toLowerCase()] : []
  );
  return result.rowCount ?? 0;
}
