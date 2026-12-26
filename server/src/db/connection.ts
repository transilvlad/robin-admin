/**
 * PostgreSQL database connection pool.
 */

import pg from 'pg';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { assertLeaderTerm, outsideLeaderTerm } from '../services/background-tasks.js';

const { Pool } = pg;

// PostgreSQL ends a slow statement itself (statement_timeout); this is for a
// server that stopped answering at all, where a query would wait forever.
const QUERY_TIMEOUT_GRACE_MS = 5_000;
export const queryTimeoutMillis = config.postgres.statementTimeoutMillis > 0
  ? config.postgres.statementTimeoutMillis + QUERY_TIMEOUT_GRACE_MS
  : undefined;

// A client whose query timed out still waits for the answer. Ending it makes a
// transaction's ROLLBACK fail at once and keeps the pool from handing it out again.
export class PooledClient extends pg.Client {
  // A connection's events run in the context it was opened in, and the pool
  // hands one opened by a leader's job to others, such as the listener for
  // configuration changes.
  override connect(...args: any[]): any {
    return outsideLeaderTerm(() => (super.connect as (...args: unknown[]) => unknown)(...args));
  }

  override query(...args: any[]): any {
    const result = (super.query as (...args: unknown[]) => unknown)(...args);
    if (result instanceof Promise) {
      result.catch((error: Error) => {
        if (error.message === 'Query read timeout') void this.end().catch(() => undefined);
      });
    }
    return result;
  }
}

export const pool = new Pool({
  Client: PooledClient,
  host: config.postgres.host,
  port: config.postgres.port,
  database: config.postgres.database,
  user: config.postgres.user,
  password: config.postgres.password,
  max: config.postgres.poolMax,
  min: config.postgres.poolMin,
  idleTimeoutMillis: config.postgres.idleTimeoutMillis,
  connectionTimeoutMillis: config.postgres.connectionTimeoutMillis,
  // Backstop so a stuck statement or an abandoned open transaction can never
  // hold a pool slot forever — Postgres will error it out, which forces the
  // client back through pg's normal release path.
  statement_timeout: config.postgres.statementTimeoutMillis,
  query_timeout: queryTimeoutMillis,
  idle_in_transaction_session_timeout: config.postgres.idleInTransactionSessionTimeoutMillis,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  application_name: 'robin-admin',
});

// pg reports a lost connection on its client, and on the pool too only while the
// client is idle. A checked-out client with no listener would crash the process,
// for example when PostgreSQL ends a transaction left idle past its timeout.
pool.on('connect', (client) => {
  logger.debug('New database connection established');
  client.on('error', (err) => {
    logger.error('Database connection lost', { error: err.message });
  });
});

// The pool repeats the error of an idle client, which its own listener logs.
pool.on('error', () => {});

/**
 * Execute a query with automatic connection management.
 */
export async function query<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  assertLeaderTerm();
  const start = Date.now();
  try {
    const result = await pool.query<T>(text, params);
    const duration = Date.now() - start;
    logger.debug('Executed query', { text: text.substring(0, 100), duration, rows: result.rowCount });
    return result;
  } catch (error) {
    logger.error('Database query failed', {
      error: (error as Error).message,
      duration: Date.now() - start,
      text: text.replace(/\s+/g, ' ').trim().substring(0, 160),
      pool: {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      },
    });
    throw error;
  }
}

/**
 * A dedicated connection without statement or query timeouts, for schema
 * changes and rebuilds that may rightly run for many minutes on a large
 * database. Releasing it closes it.
 */
export async function connectWithoutTimeouts(): Promise<pg.PoolClient> {
  assertLeaderTerm();
  const client = new pg.Client({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    connectionTimeoutMillis: config.postgres.connectionTimeoutMillis,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    application_name: 'robin-admin-maintenance',
  });
  client.on('error', (err) => {
    logger.error('Database connection lost', { error: err.message });
  });
  await client.connect();
  // The database or role may set a default of its own.
  await client.query('SET statement_timeout = 0');
  return Object.assign(client, { release: () => { void client.end().catch(() => undefined); } });
}

/**
 * Get a client from the pool for transactions.
 */
export async function getClient(): Promise<pg.PoolClient> {
  assertLeaderTerm();
  const start = Date.now();
  try {
    return await pool.connect();
  } catch (error) {
    logger.error('Database client checkout failed', {
      error: (error as Error).message,
      duration: Date.now() - start,
      pool: {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      },
    });
    throw error;
  }
}

/**
 * Test database connection.
 */
export async function testConnection(): Promise<boolean> {
  try {
    await query('SELECT 1');
    logger.info('Database connection successful');
    return true;
  } catch (error) {
    logger.error('Database connection failed', { error: (error as Error).message });
    return false;
  }
}

/**
 * Close the pool (for graceful shutdown).
 */
export async function closePool(): Promise<void> {
  await pool.end();
  logger.info('Database pool closed');
}
