/**
 * The pool against a REAL Postgres: a connection PostgreSQL ends while its
 * client is checked out must not crash the process. Skipped by default; run
 * like the other *.integration.test.ts files, one at a time.
 */
import { afterAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { config } from '../config.js';
import { closePool, connectWithoutTimeouts, getClient, pool, PooledClient, query } from './connection.js';
import { beginLeaderTerm, endLeaderTerm, runLeaderTask } from '../services/background-tasks.js';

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

  it('lets a listener on a connection a leader job opened query after that leadership', async () => {
    // With the idle connections out of the way, the job has to open its own.
    const held = await Promise.all(Array.from({ length: pool.idleCount }, () => getClient()));
    beginLeaderTerm();
    await runLeaderTask(async () => { await query('SELECT 1'); });
    endLeaderTerm();
    const listener = await getClient();
    try {
      const handled = new Promise((resolve, reject) => {
        listener.once('notification', () => { query('SELECT 1').then(resolve, reject); });
      });
      await listener.query('LISTEN leader_term_test');
      await query("SELECT pg_notify('leader_term_test', '')");
      await handled;
    } finally {
      listener.release(true);
      for (const client of held) client.release();
    }
  });

  it('runs schema work without the statement timeout of the role or database', async () => {
    await query("ALTER ROLE CURRENT_USER SET statement_timeout = '50ms'");
    const client = await connectWithoutTimeouts().finally(() => query('ALTER ROLE CURRENT_USER RESET statement_timeout'));
    try {
      expect((await client.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('0');
    } finally {
      client.release();
    }
  });

  it('ends a client whose server stopped answering', async () => {
    // A server that goes silent after the connection is made.
    let silent = false;
    const sockets: net.Socket[] = [];
    const proxy = net.createServer((socket) => {
      const upstream = net.connect(config.postgres.port, config.postgres.host);
      sockets.push(socket, upstream);
      for (const end of [socket, upstream]) end.on('error', () => undefined);
      socket.pipe(upstream);
      upstream.on('data', (chunk) => { if (!silent) socket.write(chunk); });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    const client = new PooledClient({
      host: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port, database: config.postgres.database,
      user: config.postgres.user, password: config.postgres.password, query_timeout: 200,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      const ended = new Promise<void>((resolve) => client.once('end', () => resolve()));
      silent = true;
      await expect(client.query('SELECT 1')).rejects.toThrow('Query read timeout');
      await expect(client.query('ROLLBACK')).rejects.toThrow();
      for (const socket of sockets) socket.destroy();
      await ended;
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  });
});
