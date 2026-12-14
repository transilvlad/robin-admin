/**
 * The shared replay store module backends use against their own PostgreSQL
 * database. Skipped by default; run like the other *.integration.test.ts files:
 *
 *   ROLLUP_IT_DB=1 DB_HOST=localhost DB_PORT=5433 DB_NAME=robin_test \
 *     DB_USER=test DB_PASSWORD=test npx vitest run src/services/module-identity-protocol.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, query } from '../db/connection.js';
import { createPostgresReplayStore, replayTableStatements } from './module-identity-protocol.js';

describe.skipIf(process.env.ROLLUP_IT_DB !== '1')('module identity replay store (real PostgreSQL)', () => {
  const table = `module_identity_replay_it_${Date.now().toString(36)}`;

  beforeAll(async () => {
    for (const statement of replayTableStatements(table)) await query(statement);
    // Running the statements again, as every backend start does, changes nothing.
    for (const statement of replayTableStatements(table)) await query(statement);
  });

  afterAll(async () => {
    await query(`DROP TABLE IF EXISTS ${table}`);
    await closePool();
  });

  it('accepts an ID once across replicas racing for it', async () => {
    const replicas = [createPostgresReplayStore(query, table), createPostgresReplayStore(query, table)];
    const jti = randomUUID();
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => replicas[index % 2].consume(jti, Date.now() + 30000)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('deletes IDs that expired over a minute ago and keeps the rest', async () => {
    const old = randomUUID();
    const recent = randomUUID();
    await query(`INSERT INTO ${table} (jti, expires_at) VALUES ($1, now() - interval '2 minutes'), ($2, now() - interval '10 seconds')`, [old, recent]);
    await createPostgresReplayStore(query, table).consume(randomUUID(), Date.now() + 30000);
    await expect.poll(async () => (await query(`SELECT jti FROM ${table} WHERE jti = ANY($1::text[])`, [[old, recent]])).rows.map(row => row.jti))
      .toEqual([recent]);
  });
});
