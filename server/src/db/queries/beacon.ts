import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query } from '../connection.js';
import { inTransaction, type WithinChange } from '../transaction.js';
import { ipMatchesCidrs, parseList } from '../../middleware/security.js';

export class BeaconError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface BeaconMetadata {
  name: string;
  platform: 'windows' | 'darwin' | 'linux';
  arch: 'amd64' | 'arm64';
  appVersion: string;
}

export interface BeaconDevice {
  id: string;
  adminId: number;
  adminUid: string;
  adminName: string;
  adminEmail: string;
  adminRole: string;
  allowedCidrs: string;
  name: string;
  platform: string;
  arch: string;
  appVersion: string;
  capabilities: string[];
  createdAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
/** Bounds how many addresses one user can add to SSH access lists. */
export const MAX_BEACON_DEVICES = 10;
const secret = (prefix = '') => prefix + randomBytes(32).toString('base64url');

export async function createBeaconAuthorization(input: {
  adminId: number;
  adminUid: string;
  challenge: string;
  redirectUri: string;
  device: BeaconMetadata;
}, within?: (client: PoolClient) => Promise<void>): Promise<string> {
  const code = secret();
  await inTransaction(async client => {
    const result = await client.query(`
      INSERT INTO beacon_authorizations
        (code_hash, admin_id, admin_uid, code_challenge, redirect_uri, device_name, platform, arch, app_version, expires_at)
      SELECT $1, id, uid, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP + interval '5 minutes'
      FROM admins WHERE id = $2 AND uid = $3 AND NOT disabled
      RETURNING code_hash`,
    [hash(code), input.adminId, input.adminUid, input.challenge, input.redirectUri,
      input.device.name, input.device.platform, input.device.arch, input.device.appVersion]);
    if (!result.rowCount) throw new BeaconError(401, 'Account is no longer active');
    await within?.(client);
  });
  return code;
}

export async function exchangeBeaconAuthorization(input: {
  code: string;
  verifier: string;
  redirectUri: string;
}, within?: WithinChange<{ deviceId: string; adminId: number }>): Promise<{ token: string; deviceId: string; adminId: number }> {
  return inTransaction(async (client) => {
    const codeHash = hash(input.code);
    const initial = await client.query<{ admin_id: number; admin_uid: string }>(
      'SELECT admin_id, admin_uid FROM beacon_authorizations WHERE code_hash = $1', [codeHash],
    );
    if (!initial.rows[0]) throw new BeaconError(400, 'Authorization code is invalid or expired');
    const { admin_id: adminId, admin_uid: adminUid } = initial.rows[0];
    const account = await client.query(
      'SELECT id FROM admins WHERE id = $1 AND uid = $2 AND NOT disabled FOR UPDATE', [adminId, adminUid],
    );
    if (!account.rowCount) throw new BeaconError(400, 'Authorization code is invalid or expired');
    const active = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM beacon_devices WHERE admin_id = $1 AND revoked_at IS NULL', [adminId]);
    if (active.rows[0].n >= MAX_BEACON_DEVICES) {
      throw new BeaconError(409, `Revoke one of your ${MAX_BEACON_DEVICES} Robin Beacon devices first`);
    }
    const challenge = createHash('sha256').update(input.verifier).digest('base64url');
    const authorization = await client.query<{
      device_name: string; platform: string; arch: string; app_version: string;
    }>(`
      DELETE FROM beacon_authorizations WHERE code_hash = $1 AND admin_id = $2 AND admin_uid = $3
        AND redirect_uri = $4 AND code_challenge = $5 AND expires_at > clock_timestamp()
      RETURNING device_name, platform, arch, app_version`,
    [codeHash, adminId, adminUid, input.redirectUri, challenge]);
    if (!authorization.rowCount) throw new BeaconError(400, 'Authorization code or PKCE verifier is invalid or expired');
    const token = secret('rbn_');
    const deviceId = randomUUID();
    const device = authorization.rows[0];
    await client.query(`
      INSERT INTO beacon_devices (id, admin_id, admin_uid, name, platform, arch, app_version, token_hash)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [deviceId, adminId, adminUid, device.device_name, device.platform, device.arch, device.app_version, hash(token)]);
    await within?.(client, { deviceId, adminId });
    return { token, deviceId, adminId };
  });
}

const deviceColumns = `d.id::text, d.admin_id AS "adminId", d.admin_uid::text AS "adminUid",
  a.name AS "adminName", a.email AS "adminEmail", a.role AS "adminRole", COALESCE(a.allowed_cidrs, '') AS "allowedCidrs",
  d.name, d.platform, d.arch, d.app_version AS "appVersion", d.capabilities,
  d.created_at AS "createdAt", d.last_seen_at AS "lastSeenAt", d.revoked_at AS "revokedAt"`;

export async function authenticateBeaconToken(token: string): Promise<BeaconDevice | null> {
  const result = await query<BeaconDevice>(`
    SELECT ${deviceColumns} FROM beacon_devices d
    JOIN admins a ON a.id = d.admin_id AND a.uid = d.admin_uid
    WHERE d.token_hash = $1 AND d.revoked_at IS NULL AND NOT a.disabled`, [hash(token)]);
  return result.rows[0] ?? null;
}

export interface BeaconAddress {
  network: string;
  family: 4 | 6;
  expiresAt: Date;
}

export async function listBeaconDevices(adminId?: number, deviceId?: string): Promise<Array<BeaconDevice & { addresses: BeaconAddress[] }>> {
  const result = await query<BeaconDevice & { addresses: BeaconAddress[] }>(`
    SELECT ${deviceColumns}, COALESCE((
      SELECT jsonb_agg(jsonb_build_object('network', k.network::text, 'family', k.family, 'expiresAt', k.expires_at)
        ORDER BY k.family)
      FROM host_security_known_addresses k WHERE k.beacon_device_id = d.id AND k.is_current
    ), '[]'::jsonb) AS addresses
    FROM beacon_devices d JOIN admins a ON a.id = d.admin_id AND a.uid = d.admin_uid
    WHERE ($1::integer IS NULL OR d.admin_id = $1) AND ($2::uuid IS NULL OR d.id = $2)
    ORDER BY d.created_at DESC, d.id`, [adminId ?? null, deviceId ?? null]);
  return result.rows;
}

/** onChange runs in the transaction of a new address, which is undone when it throws. */
export async function registerBeaconAddress(input: {
  device: BeaconDevice;
  ip: string;
  prefix: number;
  family: 4 | 6;
  leaseMinutes: number;
  appVersion?: string;
  capabilities?: string[];
}, onChange?: WithinChange<BeaconAddress>): Promise<{ address: BeaconAddress; changed: boolean }> {
  return inTransaction(async (client) => {
    const admin = await client.query<{ allowed_cidrs: string | null }>(`
      SELECT allowed_cidrs FROM admins
      WHERE id = $1 AND uid = $2 AND NOT disabled FOR UPDATE`,
    [input.device.adminId, input.device.adminUid]);
    if (!admin.rowCount) throw new BeaconError(401, 'Account is no longer active');
    const cidrs = parseList(admin.rows[0].allowed_cidrs ?? '');
    if (cidrs.length && !ipMatchesCidrs(input.ip, cidrs)) {
      throw new BeaconError(403, 'Your account is not allowed from this IP address');
    }
    const device = await client.query<{ name: string }>(`
      SELECT name FROM beacon_devices WHERE id = $1 AND admin_id = $2 AND admin_uid = $3
        AND revoked_at IS NULL FOR UPDATE`, [input.device.id, input.device.adminId, input.device.adminUid]);
    if (!device.rowCount) throw new BeaconError(401, 'Device is no longer authorized');
    const current = await client.query<{ id: string; same: boolean; alive: boolean }>(`
      SELECT id::text, network = network($3::inet) AS same, expires_at > CURRENT_TIMESTAMP AS alive
      FROM host_security_known_addresses WHERE beacon_device_id = $1 AND family = $2
        AND source = 'beacon' AND is_current FOR UPDATE`,
    [input.device.id, input.family, `${input.ip}/${input.prefix}`]);
    const previous = current.rows[0];
    const changed = !previous?.same || !previous.alive;
    let result;
    if (previous && !changed) {
      result = await client.query<BeaconAddress>(`
        UPDATE host_security_known_addresses SET expires_at = CURRENT_TIMESTAMP + make_interval(mins => $2)
        WHERE id = $1 RETURNING network::text, family, expires_at AS "expiresAt"`, [previous.id, input.leaseMinutes]);
    } else {
      if (previous) {
        await client.query(`
          UPDATE host_security_known_addresses
          SET expires_at = LEAST(expires_at, CURRENT_TIMESTAMP), is_current = false WHERE id = $1`, [previous.id]);
      }
      result = await client.query<BeaconAddress>(`
        INSERT INTO host_security_known_addresses
          (network, label, expires_at, source, beacon_device_id, family, valid_from, is_current)
        VALUES (network($1::inet), $2, CURRENT_TIMESTAMP + make_interval(mins => $3),
          'beacon', $4, $5, CURRENT_TIMESTAMP, true)
        RETURNING network::text, family, expires_at AS "expiresAt"`,
      [`${input.ip}/${input.prefix}`, `Robin Beacon: ${device.rows[0].name}`, input.leaseMinutes, input.device.id, input.family]);
    }
    await client.query(`
      UPDATE beacon_devices SET last_seen_at = CURRENT_TIMESTAMP, app_version = COALESCE($2, app_version),
        capabilities = COALESCE($3, capabilities)
      WHERE id = $1`, [input.device.id, input.appVersion ?? null, input.capabilities ?? null]);
    if (changed) await onChange?.(client, result.rows[0]);
    return { address: result.rows[0], changed };
  });
}

export async function revokeBeaconDevice(deviceId: string, ownerId?: number): Promise<boolean> {
  return inTransaction(async (client) => {
    const result = await client.query(`
      UPDATE beacon_devices SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP)
      WHERE id = $1 AND ($2::integer IS NULL OR admin_id = $2) RETURNING id`, [deviceId, ownerId ?? null]);
    if (result.rowCount) {
      await client.query(`
        UPDATE host_security_known_addresses SET expires_at = LEAST(expires_at, CURRENT_TIMESTAMP), is_current = false
        WHERE source = 'beacon' AND beacon_device_id = $1 AND is_current`, [deviceId]);
    }
    return Boolean(result.rowCount);
  });
}
