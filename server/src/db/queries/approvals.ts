import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { query } from '../connection.js';
import { inTransaction } from '../transaction.js';

export const APPROVAL_TTL_SECONDS = 120;
const MAX_PENDING = 3;
const COOLDOWN_DENIALS = 3;
const COOLDOWN_MINUTES = 15;
// Beacon heartbeats at least every 5 minutes; a device silent for longer can't answer.
const DEVICE_SEEN_MINUTES = 10;
const RETENTION_DAYS = 30;
// A device seen this recently still counts as the user's Beacon while it is offline.
const DEVICE_ENROLLED_DAYS = 30;

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'reported';
/** What a request approves: an app's sign-in, a Robin Admin sign-in, or a new Beacon device. */
export type ApprovalPurpose = 'app' | 'login' | 'enroll';
/** Who may read a request: the API key that made it, or the user for Robin Admin's own requests. */
export type ApprovalOwner = { keyId: number } | { adminId: number; purpose: Exclude<ApprovalPurpose, 'app'> };
export type ApprovalDecision = { decision: 'approve'; number: number } | { decision: 'deny' } | { decision: 'report' };

export class ApprovalError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Unknown, disabled, out-of-scope and Beacon-less users all get this, so requests can't enumerate users. */
export const APPROVAL_UNAVAILABLE = 'Approval is not available for this user';

export interface ApprovalKey {
  id: number;
  name: string;
  skipKnownAddress: boolean;
  /** Admin uids this key may prompt; empty means any active user. */
  users: string[];
}

export interface ApprovalPrompt {
  id: string;
  appName: string;
  context: string;
  ip: string;
  createdAt: Date;
  expiresAt: Date;
}

export const APPROVAL_NUMBER_MIN = 100000;
export const APPROVAL_NUMBER_MAX = 999999;

/** The six-digit number the sign-in page shows and the user types in Beacon. */
export function approvalNumber(): number {
  return randomInt(APPROVAL_NUMBER_MIN, APPROVAL_NUMBER_MAX + 1);
}

async function expireDue(client: pg.PoolClient): Promise<void> {
  await client.query(`UPDATE approval_requests SET status = 'expired', decided_at = expires_at
    WHERE status = 'pending' AND expires_at <= CURRENT_TIMESTAMP`);
}

/**
 * Asks a user to approve a sign-in. A known address may approve it at once: onApproved then runs in
 * the same transaction, and nothing is stored when it throws.
 */
export async function createApprovalRequest(input: {
  key: ApprovalKey | null;
  purpose: ApprovalPurpose;
  appName: string;
  user: string;
  ip: string;
  context: string;
}, onApproved?: (client: pg.PoolClient, request: { id: string; adminId: number }) => Promise<void>,
): Promise<{ id: string; adminId: number; status: ApprovalStatus; number: number; expiresAt: Date }> {
  return inTransaction(async client => {
    const admin = await client.query<{ id: number; uid: string }>(`
      SELECT a.id, a.uid::text FROM admins a
      WHERE NOT a.disabled AND (lower(a.email) = lower($1) OR a.uid::text = lower($1))
        AND EXISTS (SELECT 1 FROM beacon_devices d WHERE d.admin_id = a.id AND d.admin_uid = a.uid
          AND d.revoked_at IS NULL AND 'approvals' = ANY(d.capabilities)
          AND d.last_seen_at > CURRENT_TIMESTAMP - make_interval(mins => $2))
      FOR NO KEY UPDATE OF a`, [input.user, DEVICE_SEEN_MINUTES]);
    const target = admin.rows[0];
    if (!target || (input.key?.users.length && !input.key.users.includes(target.uid))) {
      throw new ApprovalError(422, APPROVAL_UNAVAILABLE);
    }
    await expireDue(client);
    await client.query(`DELETE FROM approval_requests WHERE admin_id = $1
      AND created_at < CURRENT_TIMESTAMP - make_interval(days => $2)`, [target.id, RETENTION_DAYS]);
    // Limits are per source, so one app can't use up the user's Robin Admin sign-ins. An app's
    // ignored prompts count as refusals, so it can't keep prompting a user who doesn't answer.
    const recent = await client.query<{ pending: number; refused: number }>(`
      SELECT count(*) FILTER (WHERE status = 'pending' AND api_key_id IS NOT DISTINCT FROM $2)::int AS pending,
             count(*) FILTER (WHERE (status IN ('denied', 'reported') OR (status = 'expired' AND $2::int IS NOT NULL))
               AND api_key_id IS NOT DISTINCT FROM $2
               AND decided_at > CURRENT_TIMESTAMP - make_interval(mins => $3))::int AS refused
      FROM approval_requests WHERE admin_id = $1`, [target.id, input.key?.id ?? null, COOLDOWN_MINUTES]);
    if (recent.rows[0].pending >= MAX_PENDING) {
      throw new ApprovalError(429, 'Too many pending approval requests for this user');
    }
    if (recent.rows[0].refused >= COOLDOWN_DENIALS) {
      throw new ApprovalError(429, 'Approval requests to this user are paused after repeated denials');
    }
    let known = false;
    if (input.key?.skipKnownAddress) {
      const lease = await client.query(`
        SELECT 1 FROM host_security_known_addresses k JOIN beacon_devices d ON d.id = k.beacon_device_id
        WHERE d.admin_id = $1 AND d.revoked_at IS NULL AND k.source = 'beacon' AND k.is_current
          AND k.expires_at > CURRENT_TIMESTAMP AND k.network >>= $2::inet LIMIT 1`, [target.id, input.ip]);
      known = Boolean(lease.rowCount);
    }
    const number = approvalNumber();
    const row = await client.query<{ id: string; status: ApprovalStatus; expires_at: Date }>(`
      INSERT INTO approval_requests (api_key_id, app_name, admin_id, ip, context, number, status, expires_at, decided_at, purpose)
      VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP + make_interval(secs => $8),
        CASE WHEN $9 THEN CURRENT_TIMESTAMP END, $10)
      RETURNING id::text, status, expires_at`,
    [input.key?.id ?? null, input.appName, target.id, input.ip, input.context, number,
      known ? 'approved' : 'pending', APPROVAL_TTL_SECONDS, known, input.purpose]);
    if (known) await onApproved?.(client, { id: row.rows[0].id, adminId: target.id });
    return { id: row.rows[0].id, adminId: target.id, status: row.rows[0].status, number, expiresAt: row.rows[0].expires_at };
  });
}

export async function getApprovalStatus(id: string, owner: ApprovalOwner): Promise<{ status: ApprovalStatus; expiresAt: Date } | null> {
  const byKey = 'keyId' in owner;
  const result = await query<{ status: ApprovalStatus; expires_at: Date }>(`
    SELECT CASE WHEN status = 'pending' AND expires_at <= CURRENT_TIMESTAMP THEN 'expired' ELSE status END AS status, expires_at
    FROM approval_requests WHERE id = $1 AND purpose = $2
      AND (api_key_id = $3 OR (api_key_id IS NULL AND admin_id = $4))`,
  [id, byKey ? 'app' : owner.purpose, byKey ? owner.keyId : null, byKey ? null : owner.adminId]);
  const row = result.rows[0];
  return row ? { status: row.status, expiresAt: row.expires_at } : null;
}

export async function listPendingApprovals(adminId: number): Promise<ApprovalPrompt[]> {
  const result = await query<ApprovalPrompt>(`
    SELECT id::text, app_name AS "appName", context, host(ip) AS ip,
           created_at AS "createdAt", expires_at AS "expiresAt"
    FROM approval_requests WHERE admin_id = $1 AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP
    ORDER BY created_at, id`, [adminId]);
  return result.rows;
}

/**
 * Records the first decision from any of the user's devices; a wrong number counts as a denial.
 * onApproved runs in the transaction of an approval, which is undone when it throws.
 */
export async function decideApproval(
  id: string, device: { id: string; adminId: number }, decision: ApprovalDecision,
  onApproved?: (client: pg.PoolClient) => Promise<void>,
): Promise<{
  status: ApprovalStatus; apiKeyId: number | null; appName: string; ip: string; context: string;
}> {
  return inTransaction(async client => {
    await expireDue(client);
    const found = await client.query<{ status: ApprovalStatus; number: number; api_key_id: number | null; app_name: string; ip: string; context: string }>(`
      SELECT status, number, api_key_id, app_name, host(ip) AS ip, context FROM approval_requests
      WHERE id = $1 AND admin_id = $2 FOR UPDATE`, [id, device.adminId]);
    const row = found.rows[0];
    if (!row) throw new ApprovalError(404, 'Approval request not found');
    if (row.status !== 'pending') throw new ApprovalError(409, `Approval request is already ${row.status}`);
    const status: ApprovalStatus = decision.decision === 'report' ? 'reported'
      : decision.decision === 'approve' && decision.number === row.number ? 'approved' : 'denied';
    await client.query(`UPDATE approval_requests SET status = $2, decided_device_id = $3, decided_at = CURRENT_TIMESTAMP
      WHERE id = $1`, [id, status, device.id]);
    if (status === 'approved') await onApproved?.(client);
    return { status, apiKeyId: row.api_key_id, appName: row.app_name, ip: row.ip, context: row.context };
  });
}

/** Uses an approved Robin Admin request once; false if it isn't approved or was already used. */
export async function consumeApproval(
  id: string, adminId: number, purpose: Exclude<ApprovalPurpose, 'app'>, context?: string, client?: pg.PoolClient,
): Promise<boolean> {
  const run: typeof query = client ? client.query.bind(client) : query;
  const result = await run(`UPDATE approval_requests SET consumed_at = CURRENT_TIMESTAMP
    WHERE id = $1 AND admin_id = $2 AND purpose = $3 AND status = 'approved' AND consumed_at IS NULL
      AND decided_at > CURRENT_TIMESTAMP - make_interval(secs => $4) AND ($5::text IS NULL OR context = $5)`,
  [id, adminId, purpose, APPROVAL_TTL_SECONDS, context ?? null]);
  return Boolean(result.rowCount);
}

/** Whether ip is a manual known address or one of the user's own current Beacon addresses. */
export async function isKnownAddressFor(adminId: number, ip: string): Promise<boolean> {
  const result = await query(`
    SELECT 1 FROM host_security_known_addresses k LEFT JOIN beacon_devices d ON d.id = k.beacon_device_id
    WHERE k.network >>= $2::inet AND (k.expires_at IS NULL OR k.expires_at > CURRENT_TIMESTAMP)
      AND (k.source = 'manual' OR (k.source = 'beacon' AND k.is_current AND d.admin_id = $1 AND d.revoked_at IS NULL))
    LIMIT 1`, [adminId, ip]);
  return Boolean(result.rowCount);
}

/** Whether the user has a Beacon that answers approvals, online or not. */
export async function hasEnrolledApprovalDevice(adminId: number): Promise<boolean> {
  const result = await query(`SELECT 1 FROM beacon_devices d JOIN admins a ON a.id = d.admin_id AND a.uid = d.admin_uid
    WHERE d.admin_id = $1 AND d.revoked_at IS NULL AND 'approvals' = ANY(d.capabilities)
      AND d.last_seen_at > CURRENT_TIMESTAMP - make_interval(days => $2) LIMIT 1`,
  [adminId, DEVICE_ENROLLED_DAYS]);
  return Boolean(result.rowCount);
}

export async function approvalBypassActive(adminId: number): Promise<boolean> {
  const result = await query('SELECT 1 FROM admins WHERE id = $1 AND approval_bypass_until > CURRENT_TIMESTAMP', [adminId]);
  return Boolean(result.rowCount);
}

/** Lets the user sign in and enroll one Beacon device without approval for an hour. */
export async function grantApprovalBypass(
  adminId: number, within?: (client: pg.PoolClient, until: Date) => Promise<void>,
): Promise<Date | null> {
  return inTransaction(async client => {
    const result = await client.query<{ until: Date }>(`UPDATE admins SET approval_bypass_until = CURRENT_TIMESTAMP + interval '1 hour'
      WHERE id = $1 RETURNING approval_bypass_until AS until`, [adminId]);
    const until = result.rows[0]?.until ?? null;
    if (until) await within?.(client, until);
    return until;
  });
}

export async function endApprovalBypass(adminId: number, client?: pg.PoolClient): Promise<void> {
  const run: typeof query = client ? client.query.bind(client) : query;
  await run('UPDATE admins SET approval_bypass_until = NULL WHERE id = $1', [adminId]);
}
