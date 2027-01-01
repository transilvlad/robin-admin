/**
 * Configuration store tables of installed modules.
 *
 * A module reads its settings from a table of its own with the shape of the
 * fleet service stores (service_id, file_name, payload_json, updated_epoch,
 * sha256). The module's database role can only read it; Robin Admin is the one
 * writer. The table is found by name: the module's slug with hyphens as
 * underscores, then `_config_store`.
 *
 * Every write names the hash of the row it replaces and is refused when the row
 * has changed since. Each write and delete is kept in module_config_revisions.
 */

import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { query } from '../connection.js';
import { inTransaction } from '../transaction.js';
import { quotePostgresIdentifier, validatePostgresIdentifier, type PostgresIdentifier } from '../postgres-identifier.js';
import {
  CLAMAV_CONFIG_STORE_TABLE,
  DOVECOT_CONFIG_STORE_TABLE,
  MARIADB_CONFIG_STORE_TABLE,
  POSTFIX_CONFIG_STORE_TABLE,
  POSTGRES_CONFIG_STORE_TABLE,
  REDIS_CONFIG_STORE_TABLE,
  ROBIN_CONFIG_STORE_TABLE,
  RSPAMD_CONFIG_STORE_TABLE,
  configStoreTableHasSchema,
} from './config-store.js';

export const MODULE_CONFIG_BASE_OWNER = 'default';
/** Revisions kept for one row; older ones are removed when a new one is written. */
export const MODULE_CONFIG_REVISIONS_KEPT = 200;
/** The largest settings document of one row, as JSON text. */
export const MODULE_CONFIG_PAYLOAD_MAX_BYTES = 1024 * 1024;

const TABLE_SUFFIX = '_config_store';
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

// A slug must never resolve to a store Robin Admin keeps for Robin or a fleet service.
const RESERVED_TABLES = new Set<string>([
  ROBIN_CONFIG_STORE_TABLE,
  RSPAMD_CONFIG_STORE_TABLE,
  CLAMAV_CONFIG_STORE_TABLE,
  DOVECOT_CONFIG_STORE_TABLE,
  POSTFIX_CONFIG_STORE_TABLE,
  REDIS_CONFIG_STORE_TABLE,
  POSTGRES_CONFIG_STORE_TABLE,
  MARIADB_CONFIG_STORE_TABLE,
]);

export class ModuleConfigStoreError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export interface ModuleConfigRow {
  serviceId: string;
  fileName: string;
  sha256: string;
  updatedEpoch: number;
}

export interface ModuleConfigRowWithPayload extends ModuleConfigRow {
  payload: Record<string, unknown>;
}

export interface ModuleConfigRevision {
  id: string;
  serviceId: string;
  fileName: string;
  action: 'write' | 'delete';
  sha256: string | null;
  previousSha256: string | null;
  adminId: number | null;
  adminName: string | null;
  createdAt: string;
}

export interface ModuleConfigRevisionWithPayload extends ModuleConfigRevision {
  payload: Record<string, unknown> | null;
}

export interface ModuleConfigActor {
  adminId: number | null;
  adminName: string | null;
}

export interface ModuleConfigChange {
  /** null when the row did not exist. */
  previous: ModuleConfigRowWithPayload | null;
  /** null after a delete. */
  current: ModuleConfigRowWithPayload | null;
  revisionId: string;
}

/** The table a module's settings are kept in, from its slug. */
export function moduleConfigStoreTable(slug: string): PostgresIdentifier {
  if (!SLUG_RE.test(slug)) {
    throw new ModuleConfigStoreError('Invalid module slug.', 400);
  }
  const name = `${slug.replaceAll('-', '_')}${TABLE_SUFFIX}`;
  if (name.length > 63) {
    throw new ModuleConfigStoreError('This module\'s slug is too long for a configuration store table.', 400);
  }
  if (RESERVED_TABLES.has(name)) {
    throw new ModuleConfigStoreError('This module\'s slug names a configuration store Robin Admin keeps for itself.', 400);
  }
  return validatePostgresIdentifier(name, 'Module configuration store table');
}

export function assertModuleConfigOwner(serviceId: string): string {
  if (!OWNER_RE.test(serviceId)) {
    throw new ModuleConfigStoreError('The service ID must be 1 to 64 letters, digits, dots, hyphens or underscores.', 400);
  }
  return serviceId;
}

export function assertModuleConfigFile(fileName: string): string {
  if (!FILE_RE.test(fileName)) {
    throw new ModuleConfigStoreError('Invalid file name.', 400);
  }
  return fileName;
}

/** The hash the caller expects the row to have: a hash, or null for a row that must not exist. */
export function parseExpectedSha256(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === 'string' && SHA256_RE.test(value)) return value;
  throw new ModuleConfigStoreError(
    'expectedSha256 is required: the hash of the row being replaced, or null when the row does not exist yet.', 400);
}

/**
 * Refuses a document the store cannot keep: PostgreSQL's jsonb takes no NUL
 * character in a string or a name, and each write is kept again as a revision,
 * so a settings document has a size no module's settings come near.
 */
export function assertModuleConfigPayload(payload: Record<string, unknown>): void {
  let nul = false;
  const text = JSON.stringify(payload, (key, value: unknown) => {
    nul ||= key.includes('\u0000') || (typeof value === 'string' && value.includes('\u0000'));
    return value;
  });
  if (nul) {
    throw new ModuleConfigStoreError('payload must not contain the NUL character (\\u0000).', 400);
  }
  if (Buffer.byteLength(text) > MODULE_CONFIG_PAYLOAD_MAX_BYTES) {
    throw new ModuleConfigStoreError(`payload must not be larger than ${MODULE_CONFIG_PAYLOAD_MAX_BYTES / 1024} KiB.`, 413);
  }
}

export function moduleConfigSha256(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function moduleConfigStoreProvisioned(table: PostgresIdentifier): Promise<boolean> {
  return configStoreTableHasSchema(table, 'service_id');
}

interface StoreRow {
  service_id: string;
  file_name: string;
  payload_json: Record<string, unknown>;
  updated_epoch: string | number;
  sha256: string;
}

function toRow(row: StoreRow): ModuleConfigRowWithPayload {
  return {
    serviceId: row.service_id,
    fileName: row.file_name,
    sha256: row.sha256,
    updatedEpoch: Number(row.updated_epoch),
    payload: row.payload_json ?? {},
  };
}

export async function listModuleConfigRows(table: PostgresIdentifier): Promise<ModuleConfigRow[]> {
  const result = await query<Omit<StoreRow, 'payload_json'>>(
    `SELECT service_id, file_name, updated_epoch, sha256
       FROM ${quotePostgresIdentifier(table)}
      ORDER BY file_name, (service_id <> '${MODULE_CONFIG_BASE_OWNER}'), service_id`,
  );
  return result.rows.map((row) => ({
    serviceId: row.service_id,
    fileName: row.file_name,
    sha256: row.sha256,
    updatedEpoch: Number(row.updated_epoch),
  }));
}

export async function getModuleConfigRow(
  table: PostgresIdentifier,
  serviceId: string,
  fileName: string,
): Promise<ModuleConfigRowWithPayload | null> {
  const result = await query<StoreRow>(
    `SELECT service_id, file_name, payload_json, updated_epoch, sha256
       FROM ${quotePostgresIdentifier(table)}
      WHERE service_id = $1 AND file_name = $2`,
    [serviceId, fileName],
  );
  return result.rows[0] ? toRow(result.rows[0]) : null;
}

async function lockRow(
  client: PoolClient,
  table: PostgresIdentifier,
  serviceId: string,
  fileName: string,
): Promise<ModuleConfigRowWithPayload | null> {
  // Two writers of a row that does not exist yet have nothing to lock, so both
  // wait on the name instead.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`module-config:${table}:${serviceId}:${fileName}`]);
  const result = await client.query<StoreRow>(
    `SELECT service_id, file_name, payload_json, updated_epoch, sha256
       FROM ${quotePostgresIdentifier(table)}
      WHERE service_id = $1 AND file_name = $2
        FOR UPDATE`,
    [serviceId, fileName],
  );
  return result.rows[0] ? toRow(result.rows[0]) : null;
}

function assertUnchanged(previous: ModuleConfigRowWithPayload | null, expectedSha256: string | null): void {
  if ((previous?.sha256 ?? null) !== expectedSha256) {
    throw new ModuleConfigStoreError(
      previous
        ? 'These settings were changed by someone else since you opened them. Reload them and apply your change again.'
        : 'These settings no longer exist. Reload them and apply your change again.',
      409,
    );
  }
}

async function recordRevision(
  client: PoolClient,
  slug: string,
  serviceId: string,
  fileName: string,
  action: 'write' | 'delete',
  payload: Record<string, unknown> | null,
  sha256: string | null,
  previousSha256: string | null,
  actor: ModuleConfigActor,
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO module_config_revisions
       (module_slug, service_id, file_name, action, payload_json, sha256, previous_sha256, admin_id, admin_name)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
     RETURNING id::text`,
    [slug, serviceId, fileName, action, payload === null ? null : JSON.stringify(payload), sha256, previousSha256,
      actor.adminId, actor.adminName],
  );
  await client.query(
    `DELETE FROM module_config_revisions
      WHERE module_slug = $1 AND service_id = $2 AND file_name = $3
        AND id <= (
          SELECT id FROM module_config_revisions
           WHERE module_slug = $1 AND service_id = $2 AND file_name = $3
           ORDER BY id DESC OFFSET $4 LIMIT 1
        )`,
    [slug, serviceId, fileName, MODULE_CONFIG_REVISIONS_KEPT],
  );
  return inserted.rows[0].id;
}

/** Writes one row when its hash is still the expected one, and records the revision. */
export async function writeModuleConfigRow(
  slug: string,
  serviceId: string,
  fileName: string,
  payload: Record<string, unknown>,
  expectedSha256: string | null,
  actor: ModuleConfigActor,
): Promise<ModuleConfigChange> {
  const table = moduleConfigStoreTable(slug);
  assertModuleConfigPayload(payload);
  const sha256 = moduleConfigSha256(payload);
  const updatedEpoch = Math.floor(Date.now() / 1000);
  return inTransaction(async (client) => {
    const previous = await lockRow(client, table, serviceId, fileName);
    assertUnchanged(previous, expectedSha256);
    await client.query(
      `INSERT INTO ${quotePostgresIdentifier(table)} (service_id, file_name, payload_json, updated_epoch, sha256)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (service_id, file_name)
       DO UPDATE SET payload_json = $3::jsonb, updated_epoch = $4, sha256 = $5`,
      [serviceId, fileName, JSON.stringify(payload), updatedEpoch, sha256],
    );
    const revisionId = await recordRevision(
      client, slug, serviceId, fileName, 'write', payload, sha256, previous?.sha256 ?? null, actor);
    return { previous, current: { serviceId, fileName, sha256, updatedEpoch, payload }, revisionId };
  });
}

/** Deletes one row when its hash is still the expected one, and records the revision. */
export async function deleteModuleConfigRow(
  slug: string,
  serviceId: string,
  fileName: string,
  expectedSha256: string,
  actor: ModuleConfigActor,
): Promise<ModuleConfigChange> {
  const table = moduleConfigStoreTable(slug);
  return inTransaction(async (client) => {
    const previous = await lockRow(client, table, serviceId, fileName);
    if (!previous) {
      throw new ModuleConfigStoreError('These settings do not exist.', 404);
    }
    assertUnchanged(previous, expectedSha256);
    await client.query(
      `DELETE FROM ${quotePostgresIdentifier(table)} WHERE service_id = $1 AND file_name = $2`,
      [serviceId, fileName],
    );
    const revisionId = await recordRevision(
      client, slug, serviceId, fileName, 'delete', null, null, previous.sha256, actor);
    return { previous, current: null, revisionId };
  });
}

interface RevisionRow {
  id: string;
  service_id: string;
  file_name: string;
  action: 'write' | 'delete';
  payload_json: Record<string, unknown> | null;
  sha256: string | null;
  previous_sha256: string | null;
  admin_id: number | null;
  admin_name: string | null;
  created_at: Date;
}

function toRevision(row: RevisionRow): ModuleConfigRevision {
  return {
    id: row.id,
    serviceId: row.service_id,
    fileName: row.file_name,
    action: row.action,
    sha256: row.sha256,
    previousSha256: row.previous_sha256,
    adminId: row.admin_id,
    adminName: row.admin_name,
    createdAt: row.created_at.toISOString(),
  };
}

const REVISION_COLUMNS = `id::text, service_id, file_name, action, sha256, previous_sha256, admin_id, admin_name, created_at`;

export async function listModuleConfigRevisions(
  slug: string,
  serviceId: string,
  fileName: string,
  limit = 50,
): Promise<ModuleConfigRevision[]> {
  const result = await query<RevisionRow>(
    `SELECT ${REVISION_COLUMNS}, NULL::jsonb AS payload_json
       FROM module_config_revisions
      WHERE module_slug = $1 AND service_id = $2 AND file_name = $3
      ORDER BY id DESC
      LIMIT $4`,
    [slug, serviceId, fileName, limit],
  );
  return result.rows.map(toRevision);
}

export async function getModuleConfigRevision(
  slug: string,
  serviceId: string,
  fileName: string,
  id: string,
): Promise<ModuleConfigRevisionWithPayload | null> {
  const result = await query<RevisionRow>(
    `SELECT ${REVISION_COLUMNS}, payload_json
       FROM module_config_revisions
      WHERE module_slug = $1 AND service_id = $2 AND file_name = $3 AND id = $4::bigint`,
    [slug, serviceId, fileName, id],
  );
  const row = result.rows[0];
  return row ? { ...toRevision(row), payload: row.payload_json } : null;
}
