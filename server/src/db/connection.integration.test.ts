/**
 * The pool against a REAL Postgres: a connection PostgreSQL ends while its
 * client is checked out must not crash the process. Skipped by default; run
 * like the other *.integration.test.ts files, one at a time.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getClient } from './connection.js';

const RUN = process.env.ROLLUP_IT_DB === '1';

describe.skipIf(!RUN)('database pool (integration)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('survives PostgreSQL ending a transaction left idle past its timeout', async () => {
    const client = await getClient();
    await client.query("SET idle_in_transaction_session_timeout = '100ms'");
    await client.query('BEGIN');
    await new Promise((resolve) => setTimeout(resolve, 1000));

    await expect(client.query('SELECT 1')).rejects.toThrow();
    client.release(true);
  });
});
