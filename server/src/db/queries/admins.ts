/**
 * Admin-related database queries.
 */

import type { PoolClient } from 'pg';
import { query } from '../connection.js';
import { inTransaction, type WithinChange } from '../transaction.js';
import type { Admin, AdminWithPassword, AdminRole } from '../../types/index.js';

interface AdminRow {
  id: number;
  uid: string;
  name: string;
  email: string;
  password_hash: string;
  role: AdminRole;
  allowed_cidrs: string | null;
  created_at: Date;
  updated_at: Date;
  last_login: Date | null;
  disabled: boolean;
}

function parseAllowedCidrs(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function serializeAllowedCidrs(value: string[] | undefined): string | null {
  if (!value || value.length === 0) {
    return null;
  }
  return value.join('\n');
}

function rowToAdmin(row: AdminRow): Admin {
  return {
    id: row.id,
    uid: row.uid,
    name: row.name,
    email: row.email,
    role: row.role,
    allowedCidrs: parseAllowedCidrs(row.allowed_cidrs),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLogin: row.last_login,
    disabled: row.disabled,
  };
}

function rowToAdminWithPassword(row: AdminRow): AdminWithPassword {
  return {
    ...rowToAdmin(row),
    passwordHash: row.password_hash,
  };
}

/**
 * Get all admins.
 */
export async function getAllAdmins(): Promise<Admin[]> {
  const result = await query<AdminRow>(
    'SELECT id, uid, name, email, role, allowed_cidrs, created_at, updated_at, last_login, disabled FROM admins ORDER BY id'
  );
  return result.rows.map(rowToAdmin);
}

/**
 * Get admin by ID.
 */
export async function getAdminById(id: number): Promise<Admin | null> {
  const result = await query<AdminRow>(
    'SELECT id, uid, name, email, role, allowed_cidrs, created_at, updated_at, last_login, disabled FROM admins WHERE id = $1',
    [id]
  );
  return result.rows[0] ? rowToAdmin(result.rows[0]) : null;
}

/**
 * Get admin by ID with password hash (for password verification).
 */
export async function getAdminByIdWithPassword(id: number): Promise<AdminWithPassword | null> {
  const result = await query<AdminRow>(
    'SELECT id, uid, name, email, password_hash, role, allowed_cidrs, created_at, updated_at, last_login, disabled FROM admins WHERE id = $1',
    [id]
  );
  return result.rows[0] ? rowToAdminWithPassword(result.rows[0]) : null;
}

/**
 * Get admin by email (includes password hash for authentication).
 */
export async function getAdminByEmail(email: string): Promise<AdminWithPassword | null> {
  const result = await query<AdminRow>(
    'SELECT id, uid, name, email, password_hash, role, allowed_cidrs, created_at, updated_at, last_login, disabled FROM admins WHERE email = $1',
    [email.toLowerCase()]
  );
  return result.rows[0] ? rowToAdminWithPassword(result.rows[0]) : null;
}

/** The login emails of every administrator, disabled ones included. */
export async function listAdminLoginEmails(): Promise<string[]> {
  const result = await query<{ email: string }>(`SELECT lower(email) AS email FROM admins WHERE role = 'admin'`);
  return result.rows.map((row) => row.email);
}

/**
 * A transaction that changes admins. They all take turns on the row that
 * numbers directory changes; taking it first keeps them from meeting halfway.
 */
function changeAdmins<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  return inTransaction(async (client) => {
    await client.query('SELECT 1 FROM admin_directory_revision FOR UPDATE');
    return run(client);
  });
}

/**
 * Create a new admin.
 */
export async function createAdmin(
  name: string,
  email: string,
  passwordHash: string,
  role: AdminRole,
  allowedCidrs: string[] = [],
  disabled: boolean = false,
  within?: WithinChange<Admin>
): Promise<Admin> {
  return changeAdmins(async (client) => {
    const result = await client.query<AdminRow>(
      `INSERT INTO admins (name, email, password_hash, role, allowed_cidrs, disabled)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, uid, name, email, role, allowed_cidrs, created_at, updated_at, last_login, disabled`,
      [name.trim(), email.toLowerCase(), passwordHash, role, serializeAllowedCidrs(allowedCidrs), disabled]
    );
    const admin = rowToAdmin(result.rows[0]);
    await within?.(client, admin);
    return admin;
  });
}

/**
 * Create the first admin, or return null when there already is one. Setup
 * requests arriving together take turns, so only one can succeed.
 */
export async function createFirstAdmin(
  name: string, email: string, passwordHash: string, within?: WithinChange<Admin>,
): Promise<Admin | null> {
  return changeAdmins(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('robin-admin-first-admin'))`);
    if ((await client.query('SELECT 1 FROM admins LIMIT 1')).rows.length > 0) return null;
    const result = await client.query<AdminRow>(
      `INSERT INTO admins (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'admin')
       RETURNING id, uid, name, email, role, allowed_cidrs, created_at, updated_at, last_login, disabled`,
      [name.trim(), email.toLowerCase(), passwordHash]
    );
    const admin = rowToAdmin(result.rows[0]);
    await within?.(client, admin);
    return admin;
  });
}

export class LastAdminError extends Error {
  override name = 'LastAdminError';
}

/**
 * Throws when `id` is the only enabled admin. The rows stay locked until the
 * transaction ends, so two requests cannot each remove the other's last admin.
 * The lock lets others refer to these admins, as an audit entry does: they
 * would otherwise wait for each other.
 */
async function lockAnotherAdmin(client: PoolClient, id: number): Promise<void> {
  const enabled = await client.query<{ id: number }>(
    `SELECT id FROM admins WHERE role = 'admin' AND NOT disabled ORDER BY id FOR NO KEY UPDATE`
  );
  if (enabled.rows.length === 1 && enabled.rows[0].id === id) {
    throw new LastAdminError('This is the last enabled admin. Promote or enable another user first.');
  }
}

/**
 * Update an admin. A new password or login email, or disabling the account,
 * also ends the recovery links mailed before it.
 */
export async function updateAdmin(
  id: number,
  updates: {
    name?: string;
    email?: string;
    passwordHash?: string;
    role?: AdminRole;
    allowedCidrs?: string[];
    disabled?: boolean;
  },
  within?: WithinChange<Admin>
): Promise<Admin | null> {
  const setClauses: string[] = ['updated_at = NOW()'];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (updates.name !== undefined) {
    setClauses.push(`name = $${paramIndex++}`);
    values.push(updates.name.trim());
  }
  if (updates.email !== undefined) {
    setClauses.push(`email = $${paramIndex++}`);
    values.push(updates.email.toLowerCase());
  }
  if (updates.passwordHash !== undefined) {
    setClauses.push(`password_hash = $${paramIndex++}`);
    values.push(updates.passwordHash);
  }
  if (updates.role !== undefined) {
    setClauses.push(`role = $${paramIndex++}`);
    values.push(updates.role);
  }
  if (updates.allowedCidrs !== undefined) {
    setClauses.push(`allowed_cidrs = $${paramIndex++}`);
    values.push(serializeAllowedCidrs(updates.allowedCidrs));
  }
  if (updates.disabled !== undefined) {
    setClauses.push(`disabled = $${paramIndex++}`);
    values.push(updates.disabled);
  }

  values.push(id);

  const update = `UPDATE admins SET ${setClauses.join(', ')}
     WHERE id = $${paramIndex} 
     RETURNING id, uid, name, email, role, allowed_cidrs, created_at, updated_at, last_login, disabled`;
  const removesAdmin = updates.disabled === true || (updates.role !== undefined && updates.role !== 'admin');
  return changeAdmins(async (client) => {
    if (removesAdmin) await lockAnotherAdmin(client, id);
    const result = await client.query<AdminRow>(update, values);
    if (!result.rows[0]) return null;
    if (updates.passwordHash !== undefined || updates.email !== undefined || updates.disabled === true) {
      await client.query('UPDATE admin_password_recovery_tokens SET used_at = CURRENT_TIMESTAMP WHERE admin_id = $1 AND used_at IS NULL', [id]);
    }
    const admin = rowToAdmin(result.rows[0]);
    await within?.(client, admin);
    return admin;
  });
}

/**
 * Delete an admin and revoke the API keys they created: the deletion clears
 * the keys' creator, so nothing could refuse them later.
 */
export async function deleteAdmin(id: number): Promise<{ deleted: boolean; revokedApiKeys: string[] }> {
  return changeAdmins(async (client) => {
    await lockAnotherAdmin(client, id);
    const keys = await client.query<{ name: string }>(
      'UPDATE admin_api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE created_by = $1 AND revoked_at IS NULL RETURNING name',
      [id]
    );
    const result = await client.query('DELETE FROM admins WHERE id = $1', [id]);
    return { deleted: (result.rowCount ?? 0) > 0, revokedApiKeys: keys.rows.map((row) => row.name) };
  });
}

export async function resetAdminPasswordWithRecoveryToken(
  tokenHash: string,
  passwordHash: string,
  within?: WithinChange<{ id: number; email: string }>,
): Promise<{ id: number; email: string } | null> {
  return changeAdmins(async (client) => {
    // Lock validation and consumption together so concurrent requests cannot reuse a token.
    const result = await client.query<{ id: number; admin_id: number; email: string }>(
      `SELECT t.id, t.admin_id, a.email
       FROM admin_password_recovery_tokens t JOIN admins a ON a.id = t.admin_id
       WHERE t.token_hash = $1 AND t.used_at IS NULL
         AND t.expires_at > CURRENT_TIMESTAMP AND NOT a.disabled
       FOR UPDATE OF t, a`, [tokenHash],
    );
    const row = result.rows[0];
    if (!row) return null;
    await client.query('UPDATE admins SET password_hash = $1, updated_at = NOW() WHERE id = $2', [passwordHash, row.admin_id]);
    await client.query('UPDATE admin_password_recovery_tokens SET used_at = CURRENT_TIMESTAMP WHERE admin_id = $1 AND used_at IS NULL', [row.admin_id]);
    await client.query(`DELETE FROM session WHERE (sess -> 'admin' ->> 'id' = $1 OR sess -> 'pendingLogin' ->> 'adminId' = $1)`, [String(row.admin_id)]);
    const admin = { id: row.admin_id, email: row.email };
    await within?.(client, admin);
    return admin;
  });
}

/**
 * Invalidate an admin's server-side sessions so a stolen or otherwise-stale
 * cookie stops working immediately, rather than remaining valid until it
 * naturally expires. Used when an account is disabled/deleted or its
 * password is changed. Pass exceptSid to keep the session making the
 * current request alive (e.g. an admin changing their own password).
 */
export async function invalidateAdminSessions(adminId: number, exceptSid?: string, client?: PoolClient): Promise<number> {
  const run: typeof query = client ? client.query.bind(client) : query;
  const result = exceptSid
    ? await run(`DELETE FROM session WHERE (sess -> 'admin' ->> 'id' = $1 OR sess -> 'pendingLogin' ->> 'adminId' = $1) AND sid != $2`, [String(adminId), exceptSid])
    : await run(`DELETE FROM session WHERE (sess -> 'admin' ->> 'id' = $1 OR sess -> 'pendingLogin' ->> 'adminId' = $1)`, [String(adminId)]);
  return result.rowCount ?? 0;
}

/**
 * Update last login time.
 */
export async function updateLastLogin(id: number): Promise<void> {
  await query('UPDATE admins SET last_login = NOW() WHERE id = $1', [id]);
}

/**
 * Count admins by role.
 */
export async function countAdminsByRole(role: AdminRole): Promise<number> {
  const result = await query<{ count: string }>(
    'SELECT COUNT(*) as count FROM admins WHERE role = $1 AND disabled = false',
    [role]
  );
  return parseInt(result.rows[0]?.count ?? '0', 10);
}

/**
 * Count total active admins.
 */
export async function countActiveAdmins(): Promise<number> {
  const result = await query<{ count: string }>(
    'SELECT COUNT(*) as count FROM admins WHERE disabled = false'
  );
  return parseInt(result.rows[0]?.count ?? '0', 10);
}
