/**
 * Changes made in one database transaction.
 */

import type { PoolClient } from 'pg';
import { getClient } from './connection.js';

/** Runs in the transaction of a change, before it is committed; when it throws, the change is undone. */
export type WithinChange<T> = (client: PoolClient, result: T) => Promise<void>;

const MAX_ATTEMPTS = 5;
// serialization_failure and deadlock_detected: PostgreSQL undid the transaction so that another one could go on.
const RETRY_CODES = ['40001', '40P01'];

export const isRetriedError = (error: unknown): boolean => RETRY_CODES.includes((error as { code?: string } | null)?.code ?? '');

/**
 * Runs `run` in a transaction, again from the start when PostgreSQL ended it to
 * resolve a deadlock. An audit entry locks the acting admin's row after the
 * rows of the change, so changes made at the same time can meet that way.
 * `run` must therefore do nothing outside the database.
 */
export async function inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (attempt >= MAX_ATTEMPTS || !isRetriedError(error)) throw error;
    } finally {
      client.release();
    }
  }
}
