import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { query } from '../db/connection.js';
import { logAudit } from '../middleware/audit.js';
import router from './robin-config.js';

vi.mock('../middleware/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../middleware/audit.js', () => ({ logAudit: vi.fn(), AuditActions: { CONFIG_UPDATE: 'config.update' } }));
vi.mock('../db/connection.js', () => ({ query: vi.fn() }));
vi.mock('../db/queries/config.js', async (original) => ({
  ...await original<typeof import('../db/queries/config.js')>(), getConfigValue: vi.fn(async () => null),
}));

let server: Server;
let base: string;
let stored: { payload_json: unknown; sha256: string } | null;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { session: { admin: { id: 1, role: 'admin' } } }); next(); });
  app.use('/config', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/config`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => {
  vi.clearAllMocks();
  stored = { payload_json: { enabled: true, password: 'test-old', port: 25 }, sha256: 'hash-1' };
  // One row, as the table's key allows.
  vi.mocked(query).mockImplementation((async (sql: string, values: unknown[] = []) => {
    if (/^\s*SELECT payload_json/.test(sql)) return { rows: stored ? [stored] : [], rowCount: stored ? 1 : 0 };
    const write = () => { stored = { payload_json: JSON.parse(values[2] as string), sha256: values[4] as string }; return { rows: [], rowCount: 1 }; };
    if (/^\s*UPDATE/.test(sql)) return stored?.sha256 === values[5] ? write() : { rows: [], rowCount: 0 };
    if (/^\s*INSERT/.test(sql)) return stored && sql.includes('DO NOTHING') ? { rows: [], rowCount: 0 } : write();
    return { rows: [], rowCount: 0 };
  }) as never);
});
const put = (body: unknown) => fetch(`${base}/default/server.json5`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

it('refuses a save over a change the editor has not seen', async () => {
  const mine = { config: { enabled: false } };
  expect((await put({ ...mine, expectedSha256: 'hash-0' })).status).toBe(409);
  expect((await put({ ...mine, expectedSha256: null })).status).toBe(409);
  expect(stored?.sha256).toBe('hash-1');
  expect(logAudit).not.toHaveBeenCalled();

  const saved = await put({ ...mine, expectedSha256: 'hash-1' });
  expect(saved.status).toBe(200);
  expect((await saved.json()).data.sha256).toBe(stored?.sha256);
  stored = null;
  expect((await put({ ...mine, expectedSha256: null })).status).toBe(200);
});

it('saves without a hash as before, and audits which settings changed but not their values', async () => {
  expect((await put({ config: { enabled: true, password: 'test-new', host: 'mx' } })).status).toBe(200);
  const context = vi.mocked(logAudit).mock.calls[0][2];
  expect(context.oldValues).toEqual({ sha256: 'hash-1' });
  expect(context.newValues).toMatchObject({ sha256: stored?.sha256, changedKeys: ['password', 'port', 'host'] });
  expect(JSON.stringify(context)).not.toContain('test-new');
});
