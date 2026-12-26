import { expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { SessionData } from 'express-session';
import { SessionStore } from './session-store.js';

const cookie = { expires: new Date('2030-01-01T00:00:00Z'), originalMaxAge: 1000 };

function storeWith(rows: unknown[]) {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows, rowCount: rows.length }));
  const store = new SessionStore({ query } as unknown as pg.Pool);
  return { query, store };
}
const get = (store: SessionStore, sid: string) => new Promise<SessionData | null | undefined>((resolve, reject) => {
  store.get(sid, (error, data) => { if (error) reject(error as Error); else resolve(data); });
});
const set = (store: SessionStore, sid: string, data: SessionData) => new Promise<void>((resolve, reject) => {
  store.set(sid, data, (error) => { if (error) reject(error as Error); else resolve(); });
});

it('updates a loaded session and never inserts it again', async () => {
  const { query, store } = storeWith([{ sess: { cookie, admin: { id: 1 } } }]);
  const data = (await get(store, 'sid-1'))!;
  query.mockClear();
  await set(store, 'sid-1', data);
  store.close();

  expect(query).toHaveBeenCalledOnce();
  const [sql, values] = query.mock.calls[0];
  expect(sql).toMatch(/^UPDATE session /);
  expect(values).toEqual([{ cookie, admin: { id: 1 } }, cookie.expires.getTime() / 1000, 'sid-1']);
});

it('inserts a new session', async () => {
  const { query, store } = storeWith([]);
  await set(store, 'sid-2', { cookie } as unknown as SessionData);
  store.close();
  expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO'))).toBe(true);
});
