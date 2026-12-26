import { beforeEach, expect, it, vi } from 'vitest';
import { getClient } from './connection.js';
import { inTransaction } from './transaction.js';

vi.mock('./connection.js', () => ({ getClient: vi.fn() }));

const query = vi.fn(async (_sql: string) => ({ rows: [] }));
const release = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getClient).mockResolvedValue({ query, release } as never);
});
const failure = (code: string) => Object.assign(new Error(code), { code });

it('runs a transaction again when PostgreSQL ended it for another one', async () => {
  const run = vi.fn().mockRejectedValueOnce(failure('40P01')).mockRejectedValueOnce(failure('40001')).mockResolvedValue('done');
  expect(await inTransaction(run)).toBe('done');
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK', 'BEGIN', 'COMMIT']);
  expect(release).toHaveBeenCalledTimes(3);
});

it('gives up after five attempts, and at once on any other error', async () => {
  const deadlocked = vi.fn().mockRejectedValue(failure('40P01'));
  await expect(inTransaction(deadlocked)).rejects.toThrow('40P01');
  expect(deadlocked).toHaveBeenCalledTimes(5);
  const duplicate = vi.fn().mockRejectedValue(failure('23505'));
  await expect(inTransaction(duplicate)).rejects.toThrow('23505');
  expect(duplicate).toHaveBeenCalledOnce();
  expect(query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(0);
  expect(release).toHaveBeenCalledTimes(6);
});
