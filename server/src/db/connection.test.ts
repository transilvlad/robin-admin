import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { logger } = await import('../logger.js');
const { pool } = await import('./connection.js');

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
