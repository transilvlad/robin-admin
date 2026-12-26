import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdminByEmail } from '../db/queries/admins.js';
import { query } from '../db/connection.js';
import { enqueuePasswordRecoveryEmail } from '../services/email/messages.js';
import { getConfig } from '../db/queries/config.js';
import { countRecentFailedLogins, getAccountLoginPressure, getActiveLoginLock, recordLoginAttempt } from '../db/queries/security.js';
import { spendPasswordCheck, verifyAdminPassword } from '../services/password.js';
import router from './auth.js';

vi.mock('../db/queries/admins.js', () => ({
  getAdminByEmail: vi.fn(),
  updateAdmin: vi.fn(),
  resetAdminPasswordWithRecoveryToken: vi.fn(),
  updateLastLogin: vi.fn(),
}));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
vi.mock('../db/queries/config.js', () => ({ getConfig: vi.fn() }));
vi.mock('../db/connection.js', () => ({ query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }));
vi.mock('../db/queries/security.js', () => ({
  countRecentFailedLogins: vi.fn(),
  getAccountLoginPressure: vi.fn(async () => ({ failures: 0, knownAddress: false })),
  getActiveLoginLock: vi.fn(),
  recordLoginAttempt: vi.fn(),
}));
vi.mock('../middleware/security.js', () => ({
  getCsrfToken: vi.fn(() => 'csrf'),
  // Every request is its own client, so the route's rate limit stays out of the way.
  getClientRateKey: vi.fn(() => `client-${Math.random()}`),
  getTrustedClientIp: vi.fn(() => '127.0.0.1'),
}));
vi.mock('../middleware/audit.js', () => ({
  AuditActions: {
    ADMIN_LOGIN: 'admin.login',
    ADMIN_LOGIN_FAILED: 'admin.login_failed',
    ADMIN_LOGIN_LOCKED: 'admin.login_locked',
    ADMIN_PASSWORD_RECOVERY_REQUESTED: 'admin.password_recovery_requested',
    ADMIN_PASSWORD_RECOVERY_COMPLETED: 'admin.password_recovery_completed',
    ADMIN_LOGOUT: 'admin.logout',
  },
  logAudit: vi.fn(),
}));
vi.mock('../services/email/messages.js', () => ({
  enqueuePasswordRecoveryEmail: vi.fn(),
}));
vi.mock('../services/password.js', () => ({
  hashAdminPassword: vi.fn().mockResolvedValue('hashed'),
  validatePasswordStrength: vi.fn(() => ({ valid: false, errors: ['weak password'] })),
  verifyAdminPassword: vi.fn(),
  spendPasswordCheck: vi.fn(),
}));
vi.mock('../db/schema.js', () => ({ needsSetup: vi.fn() }));

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/auth', router);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

describe('authentication hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 0 } as never);
  });

  it('accepts password recovery requests with a generic response', async () => {
    const response = await fetch(`${baseUrl}/recovery/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'missing@example.test' }),
    });
    expect(response.status).toBe(202);
  });

  it('uses the configured public URL for recovery emails instead of the request host', async () => {
    vi.mocked(getAdminByEmail).mockResolvedValue({
      id: 12,
      name: 'Admin',
      email: 'admin@example.test',
      role: 'admin',
      allowedCidrs: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      lastLogin: null,
      disabled: false,
      passwordHash: 'hash',
    });

    const response = await fetch(`${baseUrl}/recovery/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: 'evil.example.test',
      },
      body: JSON.stringify({ email: 'admin@example.test' }),
    });

    expect(response.status).toBe(202);
    expect(enqueuePasswordRecoveryEmail).toHaveBeenCalledWith(expect.objectContaining({
      email: 'admin@example.test',
      baseUrl: 'https://localhost:3443',
    }));
  });

  it('validates password recovery reset payloads without revealing accounts', async () => {
    const response = await fetch(`${baseUrl}/recovery/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(400);
  });

  it('locks the account for the failing address, and every account only at the address limit', async () => {
    vi.mocked(getConfig).mockResolvedValue({
      loginProtectionEnabled: true, loginMaxAttemptsPerEmail: 3, loginMaxAttemptsPerIp: 10, loginLockoutMinutes: 15,
    } as never);
    vi.mocked(getActiveLoginLock).mockResolvedValue(null);
    vi.mocked(getAdminByEmail).mockResolvedValue(null);
    const attempt = async (byEmail: number, byIp: number) => {
      vi.mocked(countRecentFailedLogins).mockResolvedValue({ byEmail, byIp });
      await fetch(`${baseUrl}/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.test', password: 'x' }),
      });
      return vi.mocked(recordLoginAttempt).mock.lastCall?.[0];
    };

    expect(await attempt(0, 0)).toMatchObject({ success: false, locksIp: false, lockedUntil: null });
    expect(await attempt(2, 2)).toMatchObject({ locksIp: false, lockedUntil: expect.any(Date) });
    expect(await attempt(0, 9)).toMatchObject({ locksIp: true, lockedUntil: expect.any(Date) });
    // An unknown account costs the same time as a known one.
    expect(spendPasswordCheck).toHaveBeenCalledTimes(3);
    expect(verifyAdminPassword).not.toHaveBeenCalled();
  });

  it('slows guesses spread over many addresses, without locking the account', async () => {
    vi.mocked(getConfig).mockResolvedValue({
      loginProtectionEnabled: true, loginMaxAttemptsPerEmail: 3, loginMaxAttemptsPerIp: 10, loginLockoutMinutes: 15,
    } as never);
    vi.mocked(getActiveLoginLock).mockResolvedValue(null);
    vi.mocked(getAdminByEmail).mockResolvedValue(null);
    vi.mocked(countRecentFailedLogins).mockResolvedValue({ byEmail: 0, byIp: 0 });
    const attempt = async (failures: number, knownAddress: boolean) => {
      vi.mocked(sleep).mockClear();
      vi.mocked(getAccountLoginPressure).mockResolvedValue({ failures, knownAddress });
      const response = await fetch(`${baseUrl}/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.test', password: 'x' }),
      });
      expect(response.status).toBe(401);
      return vi.mocked(sleep).mock.calls.length;
    };
    expect(await attempt(14, false)).toBe(0);
    expect(await attempt(15, false)).toBe(1);
    // The owner's usual address does not wait.
    expect(await attempt(1_000, true)).toBe(0);
    expect(await attempt(1_000, false)).toBe(1);
    // The password is still checked, and nothing is locked.
    expect(spendPasswordCheck).toHaveBeenCalledTimes(4);
    for (const [data] of vi.mocked(recordLoginAttempt).mock.calls) expect(data).toMatchObject({ lockedUntil: null, locksIp: false });
  });
});
