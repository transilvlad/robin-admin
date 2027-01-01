import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import router from './module-config.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const mocks = vi.hoisted(() => ({
  runtime: vi.fn(),
  provisioned: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
  revisions: vi.fn(),
  revision: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('../config.js', () => ({ config: { moduleProxySecrets: { 'example-module': 'test-module-secret' } } }));
vi.mock('../db/connection.js', () => ({ query: vi.fn(), getClient: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  getCurrentAdmin: () => ({ adminId: 7, uid: 'test-user', role: 'admin', email: 'admin@example.test', name: 'Admin' }),
}));
vi.mock('../middleware/rbac.js', () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireViewer: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../middleware/audit.js', () => ({ logAudit: mocks.audit, AuditActions: { CONFIG_UPDATE: 'config.update' } }));
vi.mock('../services/module-identity.js', () => ({ signModuleIdentity: async () => 'signed-identity' }));
vi.mock('../services/module-host-policy.js', () => ({ getModuleHostPolicy: async () => ({ timeoutSeconds: 5 }) }));
vi.mock('../services/modules.js', () => ({
  assertModuleRuntimeAccess: mocks.runtime,
  getLocalInstanceFingerprint: async () => 'test-instance',
  ModuleAccessError: class extends Error { constructor(message: string, public status = 403) { super(message); } },
}));
vi.mock('../db/queries/module-config-store.js', async (original) => ({
  ...await original<typeof import('../db/queries/module-config-store.js')>(),
  moduleConfigStoreProvisioned: mocks.provisioned,
  listModuleConfigRows: mocks.list,
  getModuleConfigRow: mocks.get,
  writeModuleConfigRow: mocks.write,
  deleteModuleConfigRow: mocks.remove,
  listModuleConfigRevisions: mocks.revisions,
  getModuleConfigRevision: mocks.revision,
}));

let upstream: Server;
let server: Server;
let base: string;
let reloadAnswer: { status: number; body: unknown };
const reloads: Array<{ path: string; method: string; secret: string | undefined; identity: string | undefined; role: string | undefined }> = [];
const address = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const listening = (s: Server) => new Promise<void>(resolve => s.once('listening', resolve));
const close = (s: Server) => new Promise<void>((resolve, reject) => s.close(error => error ? reject(error) : resolve()));
const send = (method: string, path: string, body?: unknown) => fetch(`${base}/api/module-config${path}`, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});

beforeAll(async () => {
  const remote = express();
  remote.use((req, res) => {
    reloads.push({
      path: req.originalUrl, method: req.method, secret: req.get('x-robin-module-secret'),
      identity: req.get('x-robin-module-identity'), role: req.get('x-robin-admin-role'),
    });
    res.status(reloadAnswer.status).json(reloadAnswer.body);
  });
  upstream = remote.listen(0, '127.0.0.1');
  await listening(upstream);
  const app = express();
  // Above the size a settings document may have, so the route's own check answers.
  app.use(express.json({ limit: '4mb' }));
  app.use('/api/module-config', router);
  server = app.listen(0, '127.0.0.1');
  await listening(server);
  base = address(server);
});
afterAll(async () => { await close(server); await close(upstream); });
beforeEach(() => {
  vi.clearAllMocks();
  reloads.length = 0;
  reloadAnswer = { status: 200, body: { applied: true, sync: { enabled: true } } };
  mocks.runtime.mockResolvedValue({ backendUrl: `${address(upstream)}/backend` });
  mocks.provisioned.mockResolvedValue(true);
});

it('names the table from the slug and lists its rows', async () => {
  mocks.list.mockResolvedValue([{ serviceId: 'default', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 5 }]);
  const response = await send('GET', '/example-module');
  expect(response.status).toBe(200);
  expect((await response.json()).data).toEqual({
    slug: 'example-module', table: 'example_module_config_store', provisioned: true,
    rows: [{ serviceId: 'default', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 5 }],
  });
  expect(mocks.list).toHaveBeenCalledWith('example_module_config_store');
});

it('reports a table that is not provisioned without reading it', async () => {
  mocks.provisioned.mockResolvedValue(false);
  const listed = await send('GET', '/example-module');
  expect((await listed.json()).data).toMatchObject({ provisioned: false, rows: [] });
  expect(mocks.list).not.toHaveBeenCalled();
  const written = await send('PUT', '/example-module/default/settings.json', { payload: {}, expectedSha256: null });
  expect(written.status).toBe(409);
  expect(mocks.write).not.toHaveBeenCalled();
});

it('refuses a slug that names one of Robin Admin\'s own stores', async () => {
  for (const slug of ['robin', 'rspamd', 'Bad_Slug']) {
    const response = await send('GET', `/${slug}`);
    expect(response.status).toBe(400);
  }
  expect(mocks.runtime).not.toHaveBeenCalled();
});

it('refuses a module that is not installed or not licensed', async () => {
  const { ModuleAccessError } = await import('../services/modules.js');
  mocks.runtime.mockRejectedValue(new ModuleAccessError('A valid paid module license is required.', 403));
  const response = await send('PUT', '/example-module/default/settings.json', { payload: {}, expectedSha256: null });
  expect(response.status).toBe(403);
  expect(mocks.write).not.toHaveBeenCalled();
});

it('writes a row with the expected hash and asks the module to reload', async () => {
  mocks.write.mockResolvedValue({
    previous: { serviceId: 'default', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 1, payload: {} },
    current: { serviceId: 'default', fileName: 'settings.json', sha256: HASH_B, updatedEpoch: 2, payload: { a: 1 } },
    revisionId: '12',
  });
  const response = await send('PUT', '/example-module/default/settings.json', { payload: { a: 1 }, expectedSha256: HASH_A });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data).toMatchObject({
    sha256: HASH_B, revisionId: '12',
    reload: { ok: true, status: 200, applied: true, sync: { enabled: true }, error: null },
  });
  expect(mocks.write).toHaveBeenCalledWith('example-module', 'default', 'settings.json', { a: 1 }, HASH_A,
    { adminId: null, adminName: 'Admin' });
  expect(reloads).toEqual([{
    path: '/backend/api/config/reload', method: 'POST', secret: 'test-module-secret', identity: 'signed-identity', role: 'admin',
  }]);
  expect(mocks.audit.mock.calls[0][2]).toMatchObject({
    entityType: 'module-config', entityId: 'example-module/default/settings.json',
    oldValues: { sha256: HASH_A }, newValues: { sha256: HASH_B, revisionId: '12' },
  });
});

it('requires the expected hash and an object payload', async () => {
  for (const body of [
    { payload: { a: 1 } },
    { payload: { a: 1 }, expectedSha256: 'short' },
    { payload: [1], expectedSha256: null },
    { payload: { a: 1 }, expectedSha256: null, reload: 'yes' },
  ]) {
    expect((await send('PUT', '/example-module/default/settings.json', body)).status).toBe(400);
  }
  expect((await send('PUT', '/example-module/has%20space/settings.json', { payload: {}, expectedSha256: null })).status).toBe(400);
  expect(mocks.write).not.toHaveBeenCalled();
});

it('refuses a document the store cannot keep, before writing it', async () => {
  const put = (payload: unknown) => send('PUT', '/example-module/default/settings.json', { payload, expectedSha256: null });

  const nul = await put({ name: 'a\u0000b' });
  expect(nul.status).toBe(400);
  expect((await nul.json()).error).toContain('NUL');
  expect((await put({ list: [{ 'ke\u0000y': 1 }] })).status).toBe(400);

  const large = await put({ text: 'x'.repeat(1024 * 1024) });
  expect(large.status).toBe(413);
  expect((await large.json()).error).toContain('1024 KiB');

  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
  expect(reloads).toHaveLength(0);

  // Text that only spells the escape, and a document just under the size, are written.
  mocks.write.mockResolvedValue({ previous: null, current: { serviceId: 'default', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 1, payload: {} }, revisionId: '1' });
  expect((await put({ pattern: '\\u0000' })).status).toBe(200);
  expect((await put({ text: 'x'.repeat(1024 * 1024 - 100) })).status).toBe(200);
});

it('answers 400, not 500, to a document the database refuses', async () => {
  // untranslatable_character, program_limit_exceeded, statement_too_complex
  for (const code of ['22P05', '54000', '54001']) {
    mocks.write.mockRejectedValue(Object.assign(new Error('unsupported Unicode escape sequence'), { code }));
    const response = await send('PUT', '/example-module/default/settings.json', { payload: { a: 1 }, expectedSha256: null });
    expect(response.status, code).toBe(400);
    const { error } = await response.json();
    expect(error).toContain('cannot be stored');
    expect(error).not.toContain('Unicode escape');
  }
  expect(reloads).toHaveLength(0);
});

it('answers 409 about provisioning when the table is missing or not Robin Admin\'s to write, and 500 to anything else', async () => {
  const put = () => send('PUT', '/example-module/default/settings.json', { payload: { a: 1 }, expectedSha256: null });
  mocks.write.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
  expect((await put()).status).toBe(409);
  mocks.write.mockRejectedValue(Object.assign(new Error('permission denied'), { code: '42501' }));
  expect((await put()).status).toBe(409);
  mocks.write.mockRejectedValue(new Error('connection lost'));
  expect((await put()).status).toBe(500);
});

it('answers 409 when the row changed and does not reload the module', async () => {
  const { ModuleConfigStoreError } = await import('../db/queries/module-config-store.js');
  mocks.write.mockRejectedValue(new ModuleConfigStoreError('changed by someone else', 409));
  const response = await send('PUT', '/example-module/default/settings.json', { payload: {}, expectedSha256: HASH_A });
  expect(response.status).toBe(409);
  expect(reloads).toHaveLength(0);
  expect(mocks.audit).not.toHaveBeenCalled();
});

it('keeps the write when the module refuses the rows or cannot be reached', async () => {
  mocks.write.mockResolvedValue({
    previous: null, current: { serviceId: 'node1', fileName: 'settings.json', sha256: HASH_B, updatedEpoch: 2, payload: {} },
    revisionId: '13',
  });
  reloadAnswer = { status: 200, body: { applied: false, sync: { enabled: true, lastError: 'Refused: limit must be a number' } } };
  const refused = await (await send('PUT', '/example-module/node1/settings.json', { payload: {}, expectedSha256: null })).json();
  expect(refused.success).toBe(true);
  expect(refused.data.reload).toMatchObject({ ok: true, applied: false, error: 'Refused: limit must be a number' });

  reloadAnswer = { status: 409, body: { error: 'The configuration store is not enabled' } };
  const disabled = await (await send('PUT', '/example-module/node1/settings.json', { payload: {}, expectedSha256: null })).json();
  expect(disabled.success).toBe(true);
  expect(disabled.data.reload).toMatchObject({ ok: false, status: 409, applied: null });
  expect(disabled.data.reload.error).toContain('The configuration store is not enabled');

  mocks.runtime.mockResolvedValue({ backendUrl: 'http://127.0.0.1:9' });
  const down = await (await send('PUT', '/example-module/node1/settings.json', { payload: {}, expectedSha256: null })).json();
  expect(down.success).toBe(true);
  expect(down.data.reload).toMatchObject({ ok: false, status: null });
});

it('writes without a reload when asked to', async () => {
  mocks.write.mockResolvedValue({
    previous: null, current: { serviceId: 'default', fileName: 'settings.json', sha256: HASH_B, updatedEpoch: 2, payload: {} },
    revisionId: '14',
  });
  const body = await (await send('PUT', '/example-module/default/settings.json', { payload: {}, expectedSha256: null, reload: false })).json();
  expect(body.data.reload).toBeNull();
  expect(reloads).toHaveLength(0);
});

it('deletes a row only with its hash', async () => {
  expect((await send('DELETE', '/example-module/node1/settings.json', { expectedSha256: null })).status).toBe(400);
  expect((await send('DELETE', '/example-module/node1/settings.json')).status).toBe(400);
  expect(mocks.remove).not.toHaveBeenCalled();
  mocks.remove.mockResolvedValue({
    previous: { serviceId: 'node1', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 1, payload: {} },
    current: null, revisionId: '15',
  });
  const response = await send('DELETE', '/example-module/node1/settings.json', { expectedSha256: HASH_A });
  expect(response.status).toBe(200);
  expect(mocks.remove).toHaveBeenCalledWith('example-module', 'node1', 'settings.json', HASH_A, { adminId: null, adminName: 'Admin' });
  expect(reloads).toHaveLength(1);
});

it('reloads on request and reads rows and revisions', async () => {
  const reload = await (await send('POST', '/example-module/reload')).json();
  expect(reload.data.reload).toMatchObject({ ok: true, applied: true });
  expect(mocks.audit.mock.calls[0][2]).toMatchObject({ entityType: 'module-config-reload', entityId: 'example-module' });

  mocks.get.mockResolvedValueOnce(null);
  expect((await send('GET', '/example-module/default/settings.json')).status).toBe(404);
  mocks.get.mockResolvedValueOnce({ serviceId: 'default', fileName: 'settings.json', sha256: HASH_A, updatedEpoch: 1, payload: { a: 1 } });
  expect((await (await send('GET', '/example-module/default/settings.json')).json()).data.payload).toEqual({ a: 1 });

  mocks.revisions.mockResolvedValue([{ id: '3' }]);
  expect((await (await send('GET', '/example-module/default/settings.json/revisions?limit=10')).json()).data).toEqual([{ id: '3' }]);
  expect(mocks.revisions).toHaveBeenCalledWith('example-module', 'default', 'settings.json', 10);
  expect((await send('GET', '/example-module/default/settings.json/revisions?limit=0')).status).toBe(400);
  mocks.revision.mockResolvedValue(null);
  expect((await send('GET', '/example-module/default/settings.json/revisions/9')).status).toBe(404);
  expect((await send('GET', '/example-module/default/settings.json/revisions/x')).status).toBe(400);
});
