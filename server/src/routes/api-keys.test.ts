import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import router from './api-keys.js';
import * as securityQueries from '../db/queries/security.js';
import * as configQueries from '../db/queries/config.js';
import type { ApiKeyRecord } from '../db/queries/security.js';

vi.mock('../db/queries/security.js', () => ({
  adminUidsByEmail: vi.fn(),
  createApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  listApiKeys: vi.fn(),
  revokeApiKey: vi.fn(),
}));
vi.mock('../db/queries/config.js', () => ({
  getConfig: vi.fn(),
}));
// The API key the request is made with; a signed-in admin makes it when undefined.
let requestKey: Partial<ApiKeyRecord> | undefined;
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (
    req: { session?: { admin?: { id: number; role: string } }; apiKey?: unknown },
    _res: unknown,
    next: () => void
  ) => {
    req.session = requestKey ? {} : { admin: { id: 1, role: 'admin' } };
    if (requestKey) req.apiKey = makeApiKeyRecord({ id: 50, role: 'admin', createdBy: 7, ...requestKey });
    next();
  },
}));
vi.mock('../middleware/rbac.js', () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../middleware/audit.js', () => ({
  AuditActions: { API_KEY_CREATE: 'api_key.create', API_KEY_REVOKE: 'api_key.revoke', API_KEY_DELETE: 'api_key.delete' },
  logAudit: vi.fn(),
  transactionAudit: vi.fn(async () => vi.fn()),
}));

const mockGetConfig = vi.mocked(configQueries.getConfig);
const mockCreateApiKey = vi.mocked(securityQueries.createApiKey);

const API_KEY_MAX_LIFETIME_DAYS = 30;

function makeApiKeyRecord(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 1,
    name: 'automation',
    keyPrefix: 'ra_abcdefgh',
    role: 'viewer',
    scopes: ['metrics:read'],
    allowedCidrs: [],
    createdBy: 1,
    createdAt: new Date(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
    approvalSkipKnownAddress: false,
    approvalUsers: [],
    ...overrides,
  };
}

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api-keys', router);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  requestKey = undefined;
  mockGetConfig.mockResolvedValue({
    apiKeyMaxLifetimeDays: API_KEY_MAX_LIFETIME_DAYS,
  } as Awaited<ReturnType<typeof configQueries.getConfig>>);
  mockCreateApiKey.mockImplementation(async (data) =>
    ({
      key: makeApiKeyRecord({ name: data.name, role: data.role, scopes: data.scopes, expiresAt: data.expiresAt }),
      plainText: 'ra_plaintextsecret',
    })
  );
});

function createKey(body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api-keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api-keys expiry defaulting (SEC-13)', () => {
  it('allows least-privilege Logs read and manage scopes', async () => {
    const response = await createKey({
      name: 'logs automation',
      role: 'admin',
      scopes: ['logs:read', 'logs:manage'],
    });

    expect(response.status).toBe(201);
    expect(mockCreateApiKey).toHaveBeenCalledWith(expect.objectContaining({
      scopes: ['logs:read', 'logs:manage'],
    }), expect.any(Function));
  });

  it('defaults an omitted expiresAt to the configured max lifetime instead of never expiring', async () => {
    const before = Date.now();
    const response = await createKey({
      name: 'automation',
      role: 'viewer',
      scopes: ['metrics:read'],
    });
    const after = Date.now();

    expect(response.status).toBe(201);
    expect(mockCreateApiKey).toHaveBeenCalledTimes(1);
    const passedExpiry = mockCreateApiKey.mock.calls[0][0].expiresAt;
    expect(passedExpiry).not.toBeNull();
    const expiryMs = (passedExpiry as Date).getTime();
    const expectedMin = before + API_KEY_MAX_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
    const expectedMax = after + API_KEY_MAX_LIFETIME_DAYS * 24 * 60 * 60 * 1000;
    expect(expiryMs).toBeGreaterThanOrEqual(expectedMin);
    expect(expiryMs).toBeLessThanOrEqual(expectedMax);
  });

  it('clamps an explicit expiresAt beyond the configured max lifetime', async () => {
    const farFuture = new Date(Date.now() + (API_KEY_MAX_LIFETIME_DAYS + 10) * 24 * 60 * 60 * 1000);

    const response = await createKey({
      name: 'automation',
      role: 'viewer',
      scopes: ['metrics:read'],
      expiresAt: farFuture.toISOString(),
    });

    expect(response.status).toBe(400);
    expect(mockCreateApiKey).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining(`${API_KEY_MAX_LIFETIME_DAYS} days`),
    });
  });

  it('respects an explicit expiresAt within the configured max lifetime', async () => {
    const withinRange = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

    const response = await createKey({
      name: 'automation',
      role: 'viewer',
      scopes: ['metrics:read'],
      expiresAt: withinRange.toISOString(),
    });

    expect(response.status).toBe(201);
    expect(mockCreateApiKey).toHaveBeenCalledTimes(1);
    const passedExpiry = mockCreateApiKey.mock.calls[0][0].expiresAt as Date;
    expect(passedExpiry.getTime()).toBe(withinRange.getTime());
  });

  it('rejects an unparseable explicit expiresAt', async () => {
    const response = await createKey({
      name: 'automation',
      role: 'viewer',
      scopes: ['metrics:read'],
      expiresAt: 'not-a-date',
    });

    expect(response.status).toBe(400);
    expect(mockCreateApiKey).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid expiration date',
    });
  });
});

describe('POST /api-keys approval options', () => {
  it('stores approval options only with the approvals scope and known users', async () => {
    const mockUsers = vi.mocked(securityQueries.adminUidsByEmail);
    expect((await createKey({ name: 'app', role: 'viewer', scopes: ['metrics:read'], approvalSkipKnownAddress: true })).status).toBe(400);
    mockUsers.mockResolvedValueOnce([]);
    const unknown = await createKey({ name: 'app', role: 'viewer', scopes: ['approvals:request'], approvalUsers: ['nobody@example.test'] });
    expect(unknown.status).toBe(400);
    expect(mockCreateApiKey).not.toHaveBeenCalled();
    mockUsers.mockResolvedValueOnce([{ uid: '6a8f0c1e-0b4e-4c7e-9d55-3f1a2b3c4d5e', email: 'user@example.test' }]);
    const created = await createKey({
      name: 'app', role: 'viewer', scopes: ['approvals:request'], approvalSkipKnownAddress: true, approvalUsers: [' User@Example.test '],
    });
    expect(created.status).toBe(201);
    expect(mockUsers).toHaveBeenLastCalledWith(['user@example.test']);
    expect(mockCreateApiKey).toHaveBeenCalledWith(expect.objectContaining({
      approvalSkipKnownAddress: true, approvalUsers: ['6a8f0c1e-0b4e-4c7e-9d55-3f1a2b3c4d5e'],
    }), expect.any(Function));
  });
});

describe('POST /api-keys made with an API key', () => {
  const create = async (own: Partial<ApiKeyRecord>, body: Record<string, unknown>) => {
    requestKey = own;
    const response = await createKey({ name: 'child', role: 'admin', ...body });
    return response.status;
  };

  it('never gives a scope the key does not have itself', async () => {
    for (const scope of ['*', 'users:read', 'dkim:read-key', 'approvals:request']) {
      expect(await create({ scopes: ['admin:*'] }, { scopes: ['admin:*', scope] }), scope).toBe(403);
    }
    // No wildcard covers these two.
    expect(await create({ scopes: ['*'] }, { scopes: ['approvals:request'] })).toBe(403);
    expect(await create({ scopes: ['*'] }, { scopes: ['module-alerts:publish'] })).toBe(403);
    expect(mockCreateApiKey).not.toHaveBeenCalled();

    expect(await create({ scopes: ['admin:*', 'users:read'] }, { scopes: ['admin:*', 'users:read'] })).toBe(201);
    expect(await create({ scopes: ['*'] }, { scopes: ['*'] })).toBe(201);
    expect(await create({ scopes: ['*'] }, { scopes: ['admin:*', 'users:read', 'dkim:read-key'] })).toBe(201);
    expect(await create({ scopes: ['*', 'approvals:request'] }, { scopes: ['approvals:request'] })).toBe(201);
  });

  it('never gives access from addresses the key is not allowed from', async () => {
    const own = { scopes: ['*'], allowedCidrs: ['198.51.100.0/24', '2001:db8::/32'] };
    for (const allowedCidrs of [undefined, '0.0.0.0/0', '198.51.0.0/16', '198.51.100.7,203.0.113.1', '2001:db8::/16', 'nonsense']) {
      expect(await create(own, { scopes: ['*'], allowedCidrs }), String(allowedCidrs)).toBe(403);
    }
    expect(mockCreateApiKey).not.toHaveBeenCalled();
    expect(await create(own, { scopes: ['*'], allowedCidrs: '198.51.100.7, 198.51.100.128/25, 2001:db8:1::/48' })).toBe(201);
  });

  it('never widens whom approvals are asked of, or how', async () => {
    const [jane, john] = [{ uid: 'uid-jane', email: 'jane@example.test' }, { uid: 'uid-john', email: 'john@example.test' }];
    const own = { scopes: ['*', 'approvals:request'], approvalUsers: [jane.uid] };
    const scopes = ['approvals:request'];
    expect(await create(own, { scopes })).toBe(403);
    vi.mocked(securityQueries.adminUidsByEmail).mockResolvedValueOnce([jane, john]);
    expect(await create(own, { scopes, approvalUsers: [jane.email, john.email] })).toBe(403);
    vi.mocked(securityQueries.adminUidsByEmail).mockResolvedValue([jane]);
    expect(await create(own, { scopes, approvalUsers: [jane.email], approvalSkipKnownAddress: true })).toBe(403);
    expect(mockCreateApiKey).not.toHaveBeenCalled();
    expect(await create(own, { scopes, approvalUsers: [jane.email] })).toBe(201);
    expect(await create({ ...own, approvalSkipKnownAddress: true }, { scopes, approvalUsers: [jane.email], approvalSkipKnownAddress: true })).toBe(201);
  });

  it('gives the new key the administrator of the key that made it', async () => {
    expect(await create({ scopes: ['*'] }, { scopes: ['*'] })).toBe(201);
    expect(mockCreateApiKey).toHaveBeenLastCalledWith(expect.objectContaining({ createdBy: 7 }), expect.any(Function));
    expect(await create({ scopes: ['*'], createdBy: null }, { scopes: ['*'] })).toBe(201);
    expect(mockCreateApiKey).toHaveBeenLastCalledWith(expect.objectContaining({ createdBy: null }), expect.any(Function));
  });
});
