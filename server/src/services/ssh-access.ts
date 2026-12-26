/**
 * SSH access grants: which addresses Robin Agent's SSH gate admits on a host.
 *
 * A host's list is its matching network grants plus the current Robin Beacon
 * leases of users holding a matching user grant. The gate only narrows SSH,
 * and the host's own break-glass networks are configured on the host.
 */

import { createHash } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type { PoolClient } from 'pg';
import { query } from '../db/connection.js';
import { inTransaction } from '../db/transaction.js';
import { normalizeIpNetwork } from '../middleware/security.js';
import { parseAgentLabels, AgentLabelError } from './agent-labels.js';

export class SshAccessError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const fail = (message: string, status = 400): never => {
  throw new SshAccessError(status, message);
};

/** Network grants expire within a week. */
export const MAX_NETWORK_GRANT_MS = 7 * 24 * 3_600_000;
/** "Allow my current address" lasts at most this long. */
export const MAX_SELF_GRANT_MINUTES = 480;
export const DEFAULT_SELF_GRANT_MINUTES = 60;
const MAX_SELF_GRANTS = 5;
/** Manifest expiries are rounded up so Beacon lease renewals don't change it every few minutes. */
const EXPIRY_STEP_MS = 15 * 60_000;
const MAX_MANIFEST_ENTRIES = 16_384;

export interface SshAccessGrant {
  id: string;
  adminId: number | null;
  adminName: string | null;
  adminEmail: string | null;
  network: string | null;
  ownerAdminId: number | null;
  ownerName: string | null;
  agentId: string | null;
  agentName: string | null;
  hostLabels: Record<string, string>;
  reason: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
}

/** One admitted network on a host, with why it is admitted. */
export interface SshAccessEntry {
  kind: 'grant' | 'self' | 'beacon';
  grantId: string | null;
  network: string;
  expiresAt: string;
  adminId: number | null;
  adminName: string | null;
  deviceName: string | null;
  reason: string;
}

export const SSH_GATE_MODES = ['enforcing', 'open_outage', 'open_error', 'disabled', 'unavailable'] as const;
export type SshGateMode = typeof SSH_GATE_MODES[number];

/** What the agent last reported about its gate, from its heartbeat. */
export interface SshGateState {
  enabled: boolean;
  mode: SshGateMode;
  ports: number[];
  breakGlass: string[];
  entries: number;
  appliedEtag: string | null;
  error: string | null;
  reportedAt: string;
}

const GRANT_COLUMNS = `g.id::text AS id, g.admin_id AS "adminId", subject.name AS "adminName", subject.email AS "adminEmail",
  g.network::text AS network, g.owner_admin_id AS "ownerAdminId", owner.name AS "ownerName",
  g.agent_id AS "agentId", agent.name AS "agentName", g.host_labels AS "hostLabels", g.reason,
  creator.name AS "createdBy", g.created_at AS "createdAt", g.expires_at AS "expiresAt"`;
const GRANT_JOINS = `LEFT JOIN admins subject ON subject.id = g.admin_id
  LEFT JOIN admins owner ON owner.id = g.owner_admin_id
  LEFT JOIN fleet_agents agent ON agent.agent_id = g.agent_id
  LEFT JOIN admins creator ON creator.id = g.created_by`;

// A grant applies to an agent when it names it, or names no agent and its labels are a subset of the agent's.
const SCOPE_MATCH = '(g.agent_id = a.agent_id OR (g.agent_id IS NULL AND a.labels_json @> g.host_labels))';
// Users with a current grant for agent $1, with the latest expiry (NULL = no expiry).
const ACCESS_CTES = `agent AS (SELECT agent_id, labels_json FROM fleet_agents WHERE agent_id = $1),
  user_grants AS (
    SELECT g.admin_id, CASE WHEN bool_or(g.expires_at IS NULL) THEN NULL ELSE max(g.expires_at) END AS expires_at
    FROM ssh_access_grants g
    JOIN agent a ON ${SCOPE_MATCH}
    JOIN admins ad ON ad.id = g.admin_id AND NOT ad.disabled
    WHERE g.admin_id IS NOT NULL AND (g.expires_at IS NULL OR g.expires_at > CURRENT_TIMESTAMP)
    GROUP BY g.admin_id)`;

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function mapGrant(row: SshAccessGrant & { createdAt: Date | string; expiresAt: Date | string | null }): SshAccessGrant {
  return { ...row, createdAt: iso(row.createdAt)!, expiresAt: iso(row.expiresAt) };
}

function text(input: unknown, name: string, max: number): string {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string' || input.length > max || /[\u0000-\u001f\u007f]/u.test(input)) {
    return fail(`Invalid ${name}`);
  }
  return input.trim();
}

function future(input: unknown, required: boolean, maxMs?: number): Date | null {
  if (input === undefined || input === null || input === '') {
    return required ? fail('An expiry is required') : null;
  }
  const ms = typeof input === 'string' ? Date.parse(input) : Number.NaN;
  if (!Number.isFinite(ms)) return fail('Expiry must be a timestamp');
  if (ms <= Date.now()) return fail('Expiry must be in the future');
  if (maxMs !== undefined && ms - Date.now() > maxMs) return fail('Network grants can last at most seven days');
  return new Date(ms);
}

/**
 * A network grant as the gate enforces it. IPv4-mapped IPv6 becomes IPv4, as
 * on the agent, which rejects a whole list with a network it can't use and
 * then stops enforcing. `0.0.0.0/0` and `::/0` open a host for maintenance.
 */
export function grantNetwork(value: string): string {
  const input = value.trim();
  if (input.includes('%')) return fail('Scoped addresses are not supported');
  let address: ipaddr.IPv4 | ipaddr.IPv6;
  let bits: number;
  try {
    if (input.includes('/')) {
      [address, bits] = ipaddr.parseCIDR(input);
    } else {
      address = ipaddr.parse(input);
      bits = address.kind() === 'ipv4' ? 32 : 128;
    }
  } catch {
    return fail('Each network must be an IP address or CIDR');
  }
  if (address.kind() === 'ipv6' && (address as ipaddr.IPv6).isIPv4MappedAddress()) {
    if (bits < 96) return fail('An IPv4-mapped network needs a prefix of at least /96');
    address = (address as ipaddr.IPv6).toIPv4Address();
    bits -= 96;
  }
  const network = address.kind() === 'ipv4'
    ? ipaddr.IPv4.networkAddressFromCIDR(`${address.toString()}/${bits}`)
    : ipaddr.IPv6.networkAddressFromCIDR(`${address.toString()}/${bits}`);
  if (network.toString() !== address.toString()) {
    return fail(`${input} has host bits set; use ${network.toString()}/${bits}`);
  }
  return `${address.toString()}/${bits}`;
}

export interface GrantInput {
  adminId: number | null;
  networks: string[];
  agentId: string | null;
  hostLabels: Record<string, string>;
  reason: string;
  expiresAt: Date | null;
}

/** Validates an administrator's grant request. */
export function parseGrantInput(raw: unknown): GrantInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('Expected an object');
  const input = raw as Record<string, unknown>;
  const adminId = input.adminId === undefined || input.adminId === null ? null : Number(input.adminId);
  if (adminId !== null && (!Number.isSafeInteger(adminId) || adminId < 1)) return fail('Invalid user');
  const rawNetworks = input.networks === undefined ? [] : input.networks;
  if (!Array.isArray(rawNetworks) || rawNetworks.length > 8) return fail('At most eight networks per grant');
  const networks = [...new Set(rawNetworks.map(value => typeof value === 'string'
    ? grantNetwork(value)
    : fail('Each network must be an IP address or CIDR')))];
  if ((adminId === null) === (networks.length === 0)) return fail('A grant is for either a user or networks');
  const agentId = input.agentId === undefined || input.agentId === null ? null : text(input.agentId, 'host', 64);
  let hostLabels: Record<string, string>;
  try {
    hostLabels = parseAgentLabels(input.hostLabels);
  } catch (error) {
    return fail((error as AgentLabelError).message);
  }
  if (agentId && Object.keys(hostLabels).length) return fail('Scope a grant to one host or to labels, not both');
  return {
    adminId,
    networks,
    agentId: agentId || null,
    hostLabels,
    reason: text(input.reason, 'reason', 256),
    expiresAt: future(input.expiresAt, networks.length > 0, networks.length > 0 ? MAX_NETWORK_GRANT_MS : undefined),
  };
}

export async function listSshAccessGrants(filter: { agentId?: string; adminId?: number; ownerAdminId?: number } = {}): Promise<SshAccessGrant[]> {
  const { rows } = await query<SshAccessGrant & { createdAt: Date; expiresAt: Date | null }>(`
    SELECT ${GRANT_COLUMNS} FROM ssh_access_grants g ${GRANT_JOINS}
    WHERE (g.expires_at IS NULL OR g.expires_at > CURRENT_TIMESTAMP)
      AND ($1::text IS NULL OR g.agent_id = $1 OR (g.agent_id IS NULL AND g.owner_admin_id IS NULL
        AND (SELECT labels_json FROM fleet_agents WHERE agent_id = $1) @> g.host_labels))
      AND ($2::int IS NULL OR g.admin_id = $2)
      AND ($3::int IS NULL OR g.owner_admin_id = $3)
    ORDER BY g.created_at DESC, g.id DESC LIMIT 500`,
  [filter.agentId ?? null, filter.adminId ?? null, filter.ownerAdminId ?? null]);
  return rows.map(mapGrant);
}

async function grantById(id: string, client?: PoolClient): Promise<SshAccessGrant | null> {
  const run: typeof query = client ? client.query.bind(client) : query;
  const { rows } = await run<SshAccessGrant & { createdAt: Date; expiresAt: Date | null }>(
    `SELECT ${GRANT_COLUMNS} FROM ssh_access_grants g ${GRANT_JOINS} WHERE g.id = $1`, [id]);
  return rows[0] ? mapGrant(rows[0]) : null;
}

// Grants expired over 30 days ago are pruned on write; the audit log keeps their history.
const PRUNE_EXPIRED = `DELETE FROM ssh_access_grants WHERE expires_at < CURRENT_TIMESTAMP - interval '30 days'`;

/** Runs for each grant in the transaction that gives it, which is undone when it throws. */
type OnGrant = (client: PoolClient, grant: SshAccessGrant) => Promise<void>;

/** Creates one grant per network (or one user grant) in a single transaction. */
export async function createSshAccessGrants(input: GrantInput, createdBy: number | null, onGrant?: OnGrant): Promise<SshAccessGrant[]> {
  return inTransaction(async client => {
    await client.query(PRUNE_EXPIRED);
    if (input.adminId !== null) {
      const user = await client.query('SELECT 1 FROM admins WHERE id = $1 AND NOT disabled', [input.adminId]);
      if (!user.rowCount) fail('User not found or disabled', 404);
    }
    if (input.agentId !== null) {
      const agent = await client.query('SELECT 1 FROM fleet_agents WHERE agent_id = $1', [input.agentId]);
      if (!agent.rowCount) fail('Host not found', 404);
    }
    const subjects: Array<[number | null, string | null]> = input.adminId !== null
      ? [[input.adminId, null]]
      : input.networks.map(network => [null, network]);
    const created: SshAccessGrant[] = [];
    for (const [adminId, network] of subjects) {
      const { rows } = await client.query<{ id: string }>(`
        INSERT INTO ssh_access_grants (admin_id, network, agent_id, host_labels, reason, created_by, expires_at)
        VALUES ($1, $2::cidr, $3, $4::jsonb, $5, $6, $7) RETURNING id::text`,
      [adminId, network, input.agentId, JSON.stringify(input.hostLabels), input.reason, createdBy, input.expiresAt]);
      const grant = (await grantById(rows[0].id, client))!;
      await onGrant?.(client, grant);
      created.push(grant);
    }
    return created;
  });
}

/** Deletes a grant; with ownerAdminId, only that user's own "my address" grant. */
export async function deleteSshAccessGrant(id: string, ownerAdminId?: number): Promise<SshAccessGrant> {
  if (!/^[1-9]\d{0,17}$/.test(id)) fail('Invalid grant ID');
  const grant = await grantById(id);
  if (!grant || (ownerAdminId !== undefined && grant.ownerAdminId !== ownerAdminId)) return fail('Grant not found', 404);
  await query('DELETE FROM ssh_access_grants WHERE id = $1', [id]);
  return grant;
}

/** Whether the user holds any current user grant, so may admit their own address. */
async function hasUserGrant(adminId: number): Promise<boolean> {
  const { rowCount } = await query(`
    SELECT 1 FROM ssh_access_grants g JOIN admins ad ON ad.id = g.admin_id AND NOT ad.disabled
    WHERE g.admin_id = $1 AND (g.expires_at IS NULL OR g.expires_at > CURRENT_TIMESTAMP) LIMIT 1`, [adminId]);
  return Boolean(rowCount);
}

/**
 * Admits the user's current address on the hosts their own user grants cover.
 * Re-admitting the same address extends the existing grant.
 */
export async function admitOwnAddress(adminId: number, ip: string, minutes: number, onGrant?: OnGrant): Promise<SshAccessGrant> {
  if (!Number.isSafeInteger(minutes) || minutes < 5 || minutes > MAX_SELF_GRANT_MINUTES) {
    fail(`Choose between 5 and ${MAX_SELF_GRANT_MINUTES} minutes`);
  }
  if (!await hasUserGrant(adminId)) fail('You have no SSH access to extend to this address', 403);
  const network = normalizeIpNetwork(ip) ?? fail('Could not determine your address');
  const expiresAt = new Date(Date.now() + minutes * 60_000);
  return inTransaction(async client => {
    const granted = async (id: string) => {
      const grant = (await grantById(id, client))!;
      await onGrant?.(client, grant);
      return grant;
    };
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ssh-access-self:${adminId}`]);
    await client.query(PRUNE_EXPIRED);
    const existing = await client.query<{ id: string }>(`
      UPDATE ssh_access_grants SET expires_at = $3
      WHERE owner_admin_id = $1 AND network = $2::cidr AND expires_at > CURRENT_TIMESTAMP RETURNING id::text`,
    [adminId, network, expiresAt]);
    if (existing.rows[0]) return granted(existing.rows[0].id);
    const count = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM ssh_access_grants WHERE owner_admin_id = $1 AND expires_at > CURRENT_TIMESTAMP`, [adminId]);
    if (count.rows[0].n >= MAX_SELF_GRANTS) fail('Remove one of your admitted addresses first', 409);
    const { rows } = await client.query<{ id: string }>(`
      INSERT INTO ssh_access_grants (network, owner_admin_id, reason, created_by, expires_at)
      VALUES ($1::cidr, $2, 'My current address', $2, $3) RETURNING id::text`, [network, adminId, expiresAt]);
    return granted(rows[0].id);
  });
}

/** Every network the gate on this host admits now, and why. */
export async function sshAccessEntries(agentId: string): Promise<SshAccessEntry[]> {
  const { rows } = await query<Omit<SshAccessEntry, 'expiresAt'> & { expiresAt: Date }>(`
    WITH ${ACCESS_CTES}
    SELECT 'grant' AS kind, g.id::text AS "grantId", g.network::text AS network, g.expires_at AS "expiresAt",
      NULL::int AS "adminId", NULL::text AS "adminName", NULL::text AS "deviceName", g.reason
    FROM ssh_access_grants g JOIN agent a ON ${SCOPE_MATCH}
    WHERE g.network IS NOT NULL AND g.owner_admin_id IS NULL AND g.expires_at > CURRENT_TIMESTAMP
    UNION ALL
    SELECT 'self', g.id::text, g.network::text, LEAST(g.expires_at, ug.expires_at), ad.id, ad.name, NULL, g.reason
    FROM ssh_access_grants g
    JOIN user_grants ug ON ug.admin_id = g.owner_admin_id
    JOIN admins ad ON ad.id = g.owner_admin_id
    WHERE g.owner_admin_id IS NOT NULL AND g.expires_at > CURRENT_TIMESTAMP
    UNION ALL
    SELECT 'beacon', NULL, k.network::text, LEAST(k.expires_at, ug.expires_at), ad.id, ad.name, d.name, ''
    FROM host_security_known_addresses k
    JOIN beacon_devices d ON d.id = k.beacon_device_id AND d.revoked_at IS NULL
    JOIN user_grants ug ON ug.admin_id = d.admin_id
    JOIN admins ad ON ad.id = d.admin_id
    WHERE k.source = 'beacon' AND k.is_current AND k.expires_at > CURRENT_TIMESTAMP
    ORDER BY 1, 3
    LIMIT ${MAX_MANIFEST_ENTRIES + 1}`, [agentId]);
  if (rows.length > MAX_MANIFEST_ENTRIES) fail('Too many SSH access entries for one host', 413);
  return rows.map(row => ({ ...row, expiresAt: iso(row.expiresAt)! }));
}

export interface SshAccessManifest {
  etag: string;
  entries: Array<{ network: string; expiresAt: string }>;
}

/**
 * The list the agent enforces: one entry per network with its latest expiry,
 * rounded up to 15 minutes. Empty unless the agent reports an enabled gate, so
 * operators' addresses only reach hosts that use them.
 */
export async function sshAccessManifest(agentId: string, reported?: SshGateState | null): Promise<SshAccessManifest> {
  const state = reported === undefined ? await getSshGateState(agentId) : reported;
  const latest = new Map<string, number>();
  if (state?.enabled) {
    for (const entry of await sshAccessEntries(agentId)) {
      const ms = Math.ceil(Date.parse(entry.expiresAt) / EXPIRY_STEP_MS) * EXPIRY_STEP_MS;
      latest.set(entry.network, Math.max(latest.get(entry.network) ?? 0, ms));
    }
  }
  const entries = [...latest].sort(([a], [b]) => a.localeCompare(b))
    .map(([network, ms]) => ({ network, expiresAt: new Date(ms).toISOString() }));
  return { etag: `"${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}"`, entries };
}

export interface RefusedLogin {
  sourceIp: string;
  logins: number;
  lastSeenAt: string;
  users: string[];
}

/**
 * Recent SSH logins on this host from addresses the gate would refuse with
 * today's grants: neither a network grant, a granted user's Beacon address at
 * the time of the login, nor one of the host's break-glass networks.
 */
export async function refusedLogins(agentId: string, days = 30): Promise<RefusedLogin[]> {
  const breakGlass = (await getSshGateState(agentId))?.breakGlass ?? [];
  const { rows } = await query<RefusedLogin & { lastSeenAt: Date }>(`
    WITH ${ACCESS_CTES},
    logins AS (
      SELECT (e.event->>'sourceIp')::inet AS ip, e.observed_at, e.event->>'user' AS login_user
      FROM host_security_events e
      WHERE e.agent_id = $1 AND e.event->>'type' = 'login' AND e.event->>'sourceIp' IS NOT NULL
        AND e.observed_at >= CURRENT_TIMESTAMP - make_interval(days => $2))
    SELECT host(l.ip) AS "sourceIp", count(*)::int AS logins, max(l.observed_at) AS "lastSeenAt",
      COALESCE(array_agg(DISTINCT l.login_user) FILTER (WHERE l.login_user IS NOT NULL), '{}') AS users
    FROM logins l
    WHERE NOT (l.ip <<= '127.0.0.0/8'::cidr OR l.ip <<= '::1/128'::cidr)
      AND NOT l.ip <<= ANY($3::cidr[])
      AND NOT EXISTS (
        SELECT 1 FROM ssh_access_grants g JOIN agent a ON ${SCOPE_MATCH}
        WHERE g.network IS NOT NULL AND g.owner_admin_id IS NULL AND g.expires_at > CURRENT_TIMESTAMP AND l.ip <<= g.network)
      AND NOT EXISTS (
        SELECT 1 FROM ssh_access_grants g JOIN user_grants ug ON ug.admin_id = g.owner_admin_id
        WHERE g.expires_at > CURRENT_TIMESTAMP AND l.ip <<= g.network)
      AND NOT EXISTS (
        SELECT 1 FROM host_security_known_addresses k
        JOIN beacon_devices d ON d.id = k.beacon_device_id AND (d.revoked_at IS NULL OR d.revoked_at > l.observed_at)
        JOIN user_grants ug ON ug.admin_id = d.admin_id
        WHERE k.source = 'beacon' AND l.ip <<= k.network AND k.valid_from <= l.observed_at AND l.observed_at < k.expires_at)
    GROUP BY l.ip ORDER BY logins DESC, "lastSeenAt" DESC LIMIT 50`,
  [agentId, days, breakGlass]);
  return rows.map(row => ({ ...row, lastSeenAt: iso(row.lastSeenAt)! }));
}

/** Parses the gate state from an agent heartbeat; anything malformed is dropped rather than failing the heartbeat. */
export function parseSshGateState(input: unknown, now = new Date()): SshGateState | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (typeof raw.enabled !== 'boolean' || !SSH_GATE_MODES.includes(raw.mode as SshGateMode)) return null;
  const ports = Array.isArray(raw.ports) ? raw.ports.slice(0, 16) : [];
  if (!ports.every(port => Number.isSafeInteger(port) && (port as number) >= 1 && (port as number) <= 65_535)) return null;
  const breakGlass = Array.isArray(raw.breakGlass) ? raw.breakGlass.slice(0, 64) : [];
  const networks = breakGlass.map(value => typeof value === 'string' ? normalizeIpNetwork(value) : null);
  if (networks.some(network => network === null)) return null;
  const entries = Number.isSafeInteger(raw.entries) && (raw.entries as number) >= 0 ? raw.entries as number : 0;
  const appliedEtag = typeof raw.appliedEtag === 'string' && /^"[a-f0-9]{64}"$/.test(raw.appliedEtag) ? raw.appliedEtag : null;
  const error = typeof raw.error === 'string' && raw.error ? raw.error.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 256) : null;
  return {
    enabled: raw.enabled, mode: raw.mode as SshGateMode, ports: ports as number[], breakGlass: networks as string[],
    entries, appliedEtag, error, reportedAt: now.toISOString(),
  };
}

export async function getSshGateState(agentId: string): Promise<SshGateState | null> {
  const { rows } = await query<{ state: SshGateState | null }>(
    'SELECT ssh_gate_json AS state FROM fleet_agents WHERE agent_id = $1', [agentId]);
  return rows[0]?.state ?? null;
}
