/**
 * Integration test for the module configuration store against a REAL Postgres.
 * Skipped by default. To run:
 *   ROLLUP_IT_DB=1 DB_HOST=localhost DB_PORT=5433 DB_NAME=robin_test \
 *   DB_USER=test DB_PASSWORD=test SESSION_SECRET=x \
 *   npx vitest run src/db/queries/module-config-store.integration.test.ts
 * Run one integration file at a time: they share and reset the same tables.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { initializeSchema } from '../schema.js';
import { query, closePool } from '../connection.js';
import {
  MODULE_CONFIG_REVISIONS_KEPT,
  deleteModuleConfigRow,
  getModuleConfigRevision,
  getModuleConfigRow,
  listModuleConfigRevisions,
  listModuleConfigRows,
  moduleConfigSha256,
  moduleConfigStoreProvisioned,
  moduleConfigStoreTable,
  writeModuleConfigRow,
} from './module-config-store.js';

const RUN = process.env.ROLLUP_IT_DB === '1';
const SLUG = 'example-it-module';
const TABLE = moduleConfigStoreTable(SLUG);
const FILE = 'settings.json';
const ACTOR = { adminId: null, adminName: 'Tester' };

describe.skipIf(!RUN)('module configuration store (integration)', () => {
  beforeAll(async () => {
    await initializeSchema();
    await query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      service_id VARCHAR(64) NOT NULL, file_name VARCHAR(255) NOT NULL,
      payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_epoch BIGINT NOT NULL DEFAULT 0, sha256 VARCHAR(64) NOT NULL DEFAULT '',
      PRIMARY KEY (service_id, file_name))`);
  });
  beforeEach(async () => {
    await query(`DELETE FROM ${TABLE}`);
    await query('DELETE FROM module_config_revisions WHERE module_slug = $1', [SLUG]);
  });
  afterAll(async () => {
    await query(`DROP TABLE IF EXISTS ${TABLE}`);
    await query('DELETE FROM module_config_revisions WHERE module_slug = $1', [SLUG]);
    await closePool();
  });

  it('sees the provisioned table and not a missing one', async () => {
    expect(TABLE).toBe('example_it_module_config_store');
    expect(await moduleConfigStoreProvisioned(TABLE)).toBe(true);
    expect(await moduleConfigStoreProvisioned(moduleConfigStoreTable('never-provisioned'))).toBe(false);
  });

  it('creates, replaces and deletes a row only with the hash it holds', async () => {
    const first = await writeModuleConfigRow(SLUG, 'default', FILE, { limit: 5 }, null, ACTOR);
    expect(first.previous).toBeNull();
    expect(first.current?.sha256).toBe(moduleConfigSha256({ limit: 5 }));

    await expect(writeModuleConfigRow(SLUG, 'default', FILE, { limit: 6 }, null, ACTOR)).rejects.toMatchObject({ status: 409 });
    await expect(writeModuleConfigRow(SLUG, 'default', FILE, { limit: 6 }, 'f'.repeat(64), ACTOR)).rejects.toMatchObject({ status: 409 });
    expect((await getModuleConfigRow(TABLE, 'default', FILE))?.payload).toEqual({ limit: 5 });

    const second = await writeModuleConfigRow(SLUG, 'default', FILE, { limit: 6 }, first.current!.sha256, ACTOR);
    expect(second.previous?.sha256).toBe(first.current!.sha256);
    await writeModuleConfigRow(SLUG, 'node1', FILE, { limit: 9 }, null, ACTOR);
    expect((await listModuleConfigRows(TABLE)).map((row) => row.serviceId)).toEqual(['default', 'node1']);

    await expect(deleteModuleConfigRow(SLUG, 'default', FILE, first.current!.sha256, ACTOR)).rejects.toMatchObject({ status: 409 });
    await expect(deleteModuleConfigRow(SLUG, 'absent', FILE, first.current!.sha256, ACTOR)).rejects.toMatchObject({ status: 404 });
    const removed = await deleteModuleConfigRow(SLUG, 'default', FILE, second.current!.sha256, ACTOR);
    expect(removed.current).toBeNull();
    expect(await getModuleConfigRow(TABLE, 'default', FILE)).toBeNull();

    const revisions = await listModuleConfigRevisions(SLUG, 'default', FILE);
    expect(revisions.map((revision) => [revision.action, revision.sha256, revision.previousSha256])).toEqual([
      ['delete', null, second.current!.sha256],
      ['write', second.current!.sha256, first.current!.sha256],
      ['write', first.current!.sha256, null],
    ]);
    expect(revisions[0].adminName).toBe('Tester');
    expect((await getModuleConfigRevision(SLUG, 'default', FILE, first.revisionId))?.payload).toEqual({ limit: 5 });
    expect(await getModuleConfigRevision(SLUG, 'node1', FILE, first.revisionId)).toBeNull();
  });

  it('lets one of two writers of the same new row through', async () => {
    const results = await Promise.allSettled([
      writeModuleConfigRow(SLUG, 'default', FILE, { writer: 1 }, null, ACTOR),
      writeModuleConfigRow(SLUG, 'default', FILE, { writer: 2 }, null, ACTOR),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await listModuleConfigRevisions(SLUG, 'default', FILE)).toHaveLength(1);
  });

  it('keeps a bounded number of revisions for a row', async () => {
    let sha: string | null = null;
    for (let index = 0; index < MODULE_CONFIG_REVISIONS_KEPT + 3; index += 1) {
      sha = (await writeModuleConfigRow(SLUG, 'default', FILE, { index }, sha, ACTOR)).current!.sha256;
    }
    const count = await query<{ count: string }>(
      'SELECT count(*)::text AS count FROM module_config_revisions WHERE module_slug = $1', [SLUG]);
    expect(Number(count.rows[0].count)).toBe(MODULE_CONFIG_REVISIONS_KEPT);
  });
});
