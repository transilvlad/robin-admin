import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { getClient, query } from '../connection.js';

export const APPROVAL_TTL_SECONDS = 120;
const MAX_PENDING = 3;
const COOLDOWN_DENIALS = 3;
const COOLDOWN_MINUTES = 15;
// Beacon heartbeats at least every 5 minutes; a device silent for longer can't answer.
const DEVICE_SEEN_MINUTES = 10;
const RETENTION_DAYS = 30;

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'reported';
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
  choices: number[];
  createdAt: Date;
  expiresAt: Date;
}

/** The correct number and two different decoys, in random order. */
export function approvalNumbers(): { number: number; choices: number[] } {
  const choices: number[] = [];
  while (choices.length < 3) {
    const candidate = randomInt(10, 100);
    if (!choices.includes(candidate)) choices.push(candidate);
  }
  const number = choices[0];
  for (let i = choices.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [choices[i], choices[j]] = [choices[j], choices[i]];
  }
  return { number, choices };
}

async function expireDue(client: pg.PoolClient): Promise<void> {
  await client.query(`UPDATE approval_requests SET status = 'expired', decided_at = expires_at
    WHERE status = 'pending' AND expires_at <= CURRENT_TIMESTAMP`);
}

async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function createApprovalRequest(input: {
  key: ApprovalKey | null;
  appName: string;
  user: string;
  ip: string;
  context: string;
}): Promise<{ id: string; adminId: number; status: ApprovalStatus; number: number; expiresAt: Date }> {
  return transaction(async client => {
    const admin = await client.query<{ id: number; uid: string }>(`
      SELECT a.id, a.uid::text FROM admins a
      WHERE NOT a.disabled AND (lower(a.email) = lower($1) OR a.uid::text = lower($1))
        AND EXISTS (SELECT 1 FROM beacon_devices d WHERE d.admin_id = a.id AND d.admin_uid = a.uid
          AND d.revoked_at IS NULL AND 'approvals' = ANY(d.capabilities)
          AND d.last_seen_at > CURRENT_TIMESTAMP - make_interval(mins => $2))
      FOR UPDATE OF a`, [input.user, DEVICE_SEEN_MINUTES]);
    const target = admin.rows[0];
    if (!target || (input.key?.users.length && !input.key.users.includes(target.uid))) {
      throw new ApprovalError(422, APPROVAL_UNAVAILABLE);
    }
    await expireDue(client);
    await client.query(`DELETE FROM approval_requests WHERE admin_id = $1
      AND created_at < CURRENT_TIMESTAMP - make_interval(days => $2)`, [target.id, RETENTION_DAYS]);
    const recent = await client.query<{ pending: number; refused: number }>(`
      SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
             count(*) FILTER (WHERE status IN ('denied', 'reported') AND api_key_id IS NOT DISTINCT FROM $2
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
    const { number, choices } = approvalNumbers();
    const row = await client.query<{ id: string; status: ApprovalStatus; expires_at: Date }>(`
      INSERT INTO approval_requests (api_key_id, app_name, admin_id, ip, context, number, choices, status, expires_at, decided_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP + make_interval(secs => $9),
        CASE WHEN $10 THEN CURRENT_TIMESTAMP END)
      RETURNING id::text, status, expires_at`,
    [input.key?.id ?? null, input.appName, target.id, input.ip, input.context, number, choices,
      known ? 'approved' : 'pending', APPROVAL_TTL_SECONDS, known]);
    return { id: row.rows[0].id, adminId: target.id, status: row.rows[0].status, number, expiresAt: row.rows[0].expires_at };
  });
}

/** The status of a request made with the given key (null for Robin Admin's own). */
export async function getApprovalStatus(id: string, keyId: number | null): Promise<{ status: ApprovalStatus; expiresAt: Date } | null> {
  const result = await query<{ status: ApprovalStatus; expires_at: Date }>(`
    SELECT CASE WHEN status = 'pending' AND expires_at <= CURRENT_TIMESTAMP THEN 'expired' ELSE status END AS status, expires_at
    FROM approval_requests WHERE id = $1 AND api_key_id IS NOT DISTINCT FROM $2`, [id, keyId]);
  const row = result.rows[0];
  return row ? { status: row.status, expiresAt: row.expires_at } : null;
}

export async function listPendingApprovals(adminId: number): Promise<ApprovalPrompt[]> {
  const result = await query<ApprovalPrompt>(`
    SELECT id::text, app_name AS "appName", context, host(ip) AS ip, choices,
           created_at AS "createdAt", expires_at AS "expiresAt"
    FROM approval_requests WHERE admin_id = $1 AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP
    ORDER BY created_at, id`, [adminId]);
  return result.rows;
}

/** Records the first decision from any of the user's devices; a wrong number counts as a denial. */
export async function decideApproval(id: string, device: { id: string; adminId: number }, decision: ApprovalDecision): Promise<{
  status: ApprovalStatus; apiKeyId: number | null; appName: string; ip: string; context: string;
}> {
  return transaction(async client => {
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
    return { status, apiKeyId: row.api_key_id, appName: row.app_name, ip: row.ip, context: row.context };
  });
}
