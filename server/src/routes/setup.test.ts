import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFirstAdmin } from '../db/queries/admins.js';
import router from './setup.js';

vi.mock('../db/schema.js', () => ({ getSetupSessionId: () => 'test-setup-id', clearSetupSessionId: vi.fn(), needsSetup: vi.fn(async () => true) }));
vi.mock('../db/queries/admins.js', () => ({ createFirstAdmin: vi.fn() }));
vi.mock('../db/queries/config.js', () => ({ setConfigValue: vi.fn(), SETUP_GUIDE_PENDING_KEY: 'setupGuidePending' }));
vi.mock('../middleware/audit.js', () => ({ transactionAudit: async () => audit, AuditActions: { ADMIN_CREATE: 'admin.create' } }));

const audit = vi.fn();

let server: Server;
let url: string;
beforeAll(async () => {
  server = express().use(express.json()).use('/setup', router).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/setup`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => { vi.clearAllMocks(); });
const setUp = () => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ setupId: 'test-setup-id', name: 'First', email: 'first@example.test', password: 'Setup-Test-1' }),
});

it('audits the first admin, and refuses a setup that lost to another one', async () => {
  const client = {} as never;
  vi.mocked(createFirstAdmin).mockImplementationOnce(async (_name, _email, _hash, within) => {
    const admin = { id: 1, name: 'First', email: 'first@example.test', role: 'admin' } as never;
    await within?.(client, admin);
    return admin;
  });
  expect((await setUp()).status).toBe(201);
  expect(audit).toHaveBeenCalledWith(client, 'admin.create', {
    entityType: 'admin', entityId: '1', newValues: { name: 'First', email: 'first@example.test', role: 'admin', firstSetup: true },
  }, 1);

  vi.mocked(createFirstAdmin).mockResolvedValueOnce(null);
  expect((await setUp()).status).toBe(400);
  expect(audit).toHaveBeenCalledOnce();
});
