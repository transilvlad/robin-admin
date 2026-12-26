import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import router from './profile.js';
import * as adminsQueries from '../db/queries/admins.js';
import * as passwordService from '../services/password.js';
import { enqueueLoginEmailChangedNotice } from '../services/email/messages.js';

vi.mock('../middleware/auth.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../middleware/audit.js', () => ({
  AuditActions: {
    ADMIN_UPDATE: 'admin-update',
  },
  transactionAudit: vi.fn(async () => vi.fn()),
}));

vi.mock('../db/queries/admins.js', () => ({
  getAdminById: vi.fn(),
  getAdminByIdWithPassword: vi.fn(),
  updateAdmin: vi.fn(),
  invalidateAdminSessions: vi.fn(),
}));

vi.mock('../services/password.js', () => ({
  hashAdminPassword: vi.fn(),
  verifyAdminPassword: vi.fn(),
  validatePasswordStrength: (password: string) => ({ valid: password.length >= 12, errors: password.length >= 12 ? [] : ['too short'] }),
}));

vi.mock('../services/email/messages.js', () => ({ enqueueLoginEmailChangedNotice: vi.fn() }));
vi.mock('../middleware/security.js', () => ({ getTrustedClientIp: async () => '203.0.113.5' }));

vi.mock('../logger.js', () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const mockGetAdminById = vi.mocked(adminsQueries.getAdminById);
const mockUpdateAdmin = vi.mocked(adminsQueries.updateAdmin);
const mockGetAdminByIdWithPassword = vi.mocked(adminsQueries.getAdminByIdWithPassword);
const mockInvalidateAdminSessions = vi.mocked(adminsQueries.invalidateAdminSessions);
const mockVerifyAdminPassword = vi.mocked(passwordService.verifyAdminPassword);
const mockHashAdminPassword = vi.mocked(passwordService.hashAdminPassword);

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.sessionID = 'current-sid';
    req.session = {
      admin: {
        id: 1,
        name: 'Robin Admin',
        email: 'admin@example.com',
        role: 'admin',
        allowedCidrs: [],
      },
    };
    next();
  });
  app.use('/profile', router);
  server = app.listen(0);

  await new Promise<void>((resolve) => {
    server.once('listening', () => resolve());
  });

  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/profile`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('profile routes', () => {
  it('updates the current admin name and email', async () => {
    mockVerifyAdminPassword.mockResolvedValue(true);
    mockGetAdminByIdWithPassword.mockResolvedValue({
      passwordHash: 'old-hash',
      id: 1,
      uid: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4',
      name: 'Robin Admin',
      email: 'admin@example.com',
      role: 'admin',
      allowedCidrs: ['203.0.113.0/24'],
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      updatedAt: new Date('2024-01-01T00:00:00.000Z'),
      lastLogin: new Date('2024-01-02T00:00:00.000Z'),
      disabled: false,
    } as never);
    mockUpdateAdmin.mockResolvedValue({
      id: 1,
      uid: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4',
      name: 'Robin Ops',
      email: 'ops@example.com',
      role: 'admin',
      allowedCidrs: ['203.0.113.0/24'],
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      updatedAt: new Date('2024-01-03T00:00:00.000Z'),
      lastLogin: new Date('2024-01-02T00:00:00.000Z'),
      disabled: false,
    } as never);

    const response = await fetch(baseUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Robin Ops',
        currentPassword: 'old-password',
        email: 'ops@example.com',
        uid: 'client-forged-identity',
      }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockUpdateAdmin).toHaveBeenCalledWith(1, { name: 'Robin Ops', email: 'ops@example.com' }, expect.any(Function));
    expect(body.data).toMatchObject({
      uid: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4',
      name: 'Robin Ops',
      email: 'ops@example.com',
      allowedCidrs: ['203.0.113.0/24'],
    });
    expect(mockVerifyAdminPassword).toHaveBeenCalledWith('old-password', 'old-hash');
    expect(enqueueLoginEmailChangedNotice).toHaveBeenCalledWith({
      oldEmail: 'admin@example.com', newEmail: 'ops@example.com', ipAddress: '203.0.113.5',
    });
  });

  it('asks for the current password to change the email, not the name', async () => {
    const admin = { id: 1, name: 'Robin Admin', email: 'admin@example.com', role: 'admin', allowedCidrs: [], passwordHash: 'old-hash' };
    mockGetAdminByIdWithPassword.mockResolvedValue(admin as never);
    mockUpdateAdmin.mockResolvedValue(admin as never);
    const put = (body: unknown) => fetch(baseUrl, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    expect((await put({ name: 'Robin Admin', email: 'ops@example.com' })).status).toBe(400);
    mockVerifyAdminPassword.mockResolvedValue(false);
    expect((await put({ name: 'Robin Admin', email: 'ops@example.com', currentPassword: 'wrong' })).status).toBe(400);
    expect(mockUpdateAdmin).not.toHaveBeenCalled();
    expect((await put({ name: 'Other name', email: 'admin@example.com' })).status).toBe(200);
    expect(enqueueLoginEmailChangedNotice).not.toHaveBeenCalled();
  });

  it('holds a new password to the password policy', async () => {
    const response = await fetch(`${baseUrl}/password`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'old-password', newPassword: 'short-pass' }),
    });
    expect(response.status).toBe(400);
    expect(mockUpdateAdmin).not.toHaveBeenCalled();
  });

  it('changing password invalidates other sessions but keeps the current one', async () => {
    mockGetAdminByIdWithPassword.mockResolvedValue({
      id: 1,
      name: 'Robin Admin',
      email: 'admin@example.com',
      role: 'admin',
      allowedCidrs: [],
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
      updatedAt: new Date('2024-01-01T00:00:00.000Z'),
      lastLogin: null,
      disabled: false,
      passwordHash: 'old-hash',
    } as never);
    mockVerifyAdminPassword.mockResolvedValue(true);
    mockHashAdminPassword.mockResolvedValue('new-hash');
    const client = {} as never;
    mockUpdateAdmin.mockImplementation(async (_id, _updates, within) => {
      await within?.(client, {} as never);
      return {} as never;
    });

    const response = await fetch(`${baseUrl}/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'old-password', newPassword: 'new-password-123' }),
    });

    expect(response.status).toBe(200);
    expect(mockUpdateAdmin).toHaveBeenCalledWith(1, { passwordHash: 'new-hash' }, expect.any(Function));
    expect(mockInvalidateAdminSessions).toHaveBeenCalledWith(1, 'current-sid', client);
  });
});
