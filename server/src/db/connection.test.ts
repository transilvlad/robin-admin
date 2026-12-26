import { EventEmitter } from 'events';
import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { logger } = await import('../logger.js');
const { connectWithoutTimeouts, getClient, pool, PooledClient, query } = await import('./connection.js');
const { assertLeaderTerm, beginLeaderTerm, endLeaderTerm, runBackgroundTask, runLeaderTask } = await import('../services/background-tasks.js');

describe('database pool', () => {
  it('logs a connection PostgreSQL ends while its client is checked out, instead of crashing', () => {
    // pg emits a lost connection on the client; with no listener the process would exit.
    const client = new EventEmitter();
    pool.emit('connect', client);

    expect(() => client.emit('error', new Error('terminating connection due to idle-in-transaction timeout')))
      .not.toThrow();
    expect(logger.error).toHaveBeenCalledWith('Database connection lost',
      { error: 'terminating connection due to idle-in-transaction timeout' });
  });

  it('logs the error of an idle client once', () => {
    vi.mocked(logger.error).mockClear();
    const client = new EventEmitter();
    pool.emit('connect', client);

    const error = new Error('Connection terminated unexpectedly');
    client.emit('error', error);
    pool.emit('error', error, client);

    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('database work of a leader\'s job', () => {
  it('does not leave its term on a connection it opened, which others use later', async () => {
    let peer!: net.Socket;
    const server = net.createServer((socket) => { peer = socket; });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const client = new PooledClient({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port });
    client.on('error', () => undefined);
    // As the configuration-change listener does with a notification.
    const handled = new Promise<void>((resolve, reject) => {
      client.on('end', () => { try { assertLeaderTerm(); resolve(); } catch (error) { reject(error as Error); } });
    });
    try {
      beginLeaderTerm();
      const job = runLeaderTask(async () => { await client.connect(); });
      await vi.waitFor(() => expect(peer).toBeDefined());
      endLeaderTerm();
      peer.destroy();
      await expect(job).rejects.toThrow('Connection terminated');
      await expect(handled).resolves.toBeUndefined();
    } finally {
      endLeaderTerm();
      server.close();
    }
  });

  it('is refused once leadership is lost, but not for other work or the next term', async () => {
    const reached = vi.spyOn(pool, 'query').mockImplementation((async () => ({ rows: [], rowCount: 0 })) as never);
    const connected = vi.spyOn(pool, 'connect').mockImplementation((async () => ({})) as never);
    let resume!: () => void;
    const leadershipLost = new Promise<void>((resolve) => { resume = resolve; });
    const work = async () => {
      await query('SELECT 1');
      await leadershipLost;
      await query('UPDATE t SET x = 1');
    };
    try {
      beginLeaderTerm();
      const job = runLeaderTask(work);
      const transaction = runLeaderTask(async () => { await leadershipLost; await getClient(); });
      const maintenance = runLeaderTask(async () => { await leadershipLost; await connectWithoutTimeouts(); });
      const delivery = runBackgroundTask(work);
      endLeaderTerm();
      beginLeaderTerm();
      const nextJob = runLeaderTask(work);
      resume();
      await expect(job).rejects.toThrow('Leadership was lost');
      await expect(transaction).rejects.toThrow('Leadership was lost');
      await expect(maintenance).rejects.toThrow('Leadership was lost');
      await expect(delivery).resolves.toBeUndefined();
      await expect(nextJob).resolves.toBeUndefined();
      expect(reached.mock.calls.filter(([text]) => String(text).startsWith('UPDATE'))).toHaveLength(2);
      expect(connected).not.toHaveBeenCalled();
    } finally {
      endLeaderTerm();
      reached.mockRestore();
      connected.mockRestore();
    }
  });
});
