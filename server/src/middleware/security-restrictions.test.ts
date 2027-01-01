import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getConfigMock, getConfigValueMock, getAdminByIdMock, findActiveIpJailMatchMock, getApiKeyByTokenMock, touchApiKeyMock } = vi.hoisted(() => ({
  getConfigMock: vi.fn(),
  getConfigValueMock: vi.fn(),
  getAdminByIdMock: vi.fn(),
  findActiveIpJailMatchMock: vi.fn(),
  getApiKeyByTokenMock: vi.fn(),
  touchApiKeyMock: vi.fn(),
}));

vi.mock('../db/queries/config.js', () => ({
  getConfig: getConfigMock,
  getConfigValue: getConfigValueMock,
}));

vi.mock('../db/queries/admins.js', () => ({
  getAdminById: getAdminByIdMock,
}));

vi.mock('../db/queries/security.js', async (original) => ({
  addressKey: (await original<typeof import('../db/queries/security.js')>()).addressKey,
  findActiveIpJailMatch: findActiveIpJailMatchMock,
  getApiKeyByToken: getApiKeyByTokenMock,
  hashSecret: (value: string) => value,
  touchApiKey: touchApiKeyMock,
}));

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('node:dns/promises', () => ({ default: { lookup: lookupMock } }));

import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  apiKeyScopeError, attachApiKey, csrfProtection, enforceIpRestrictions, requireIngestionAuth, requireIngestionCredential, getClientRateKey, getTrustedClientIp, hasApiKeyRole, hasApiKeyScope, isLoopbackConnection, isTrustedProxy, refreshTrustedProxies,
  resetTrustedProxyState, startTrustedProxyRefresh,
} from './security.js';

describe('enforceIpRestrictions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getConfigValueMock.mockResolvedValue(null);
    findActiveIpJailMatchMock.mockResolvedValue(null);
    getApiKeyByTokenMock.mockResolvedValue(null);
    touchApiKeyMock.mockResolvedValue(undefined);
  });

  it('requires the request IP to satisfy both global and admin-specific CIDR policies', async () => {
    getConfigMock.mockResolvedValue({
      trustedProxyCidrs: '',
      globalIpAllowlist: '203.0.113.0/24',
    });
    getAdminByIdMock.mockResolvedValue({
      id: 1,
      uid: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4',
      name: 'Robin Admin',
      email: 'admin@example.com',
      role: 'admin',
      allowedCidrs: ['203.0.113.10/32'],
      disabled: false,
    });

    const req = {
      socket: { remoteAddress: '203.0.113.11' },
      session: {
        admin: {
          id: 1,
          uid: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4',
          name: 'Robin Admin',
          email: 'admin@example.com',
          role: 'admin',
          allowedCidrs: [],
        },
      },
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    await enforceIpRestrictions(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Your administrator account is not allowed from this IP address',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('does not weaken the global allowlist when admin CIDRs are empty', async () => {
    getConfigMock.mockResolvedValue({
      trustedProxyCidrs: '',
      globalIpAllowlist: '203.0.113.0/24',
    });
    getAdminByIdMock.mockResolvedValue({
      id: 1,
      name: 'Robin Admin',
      email: 'admin@example.com',
      role: 'admin',
      allowedCidrs: [],
      disabled: false,
    });

    const req = {
      socket: { remoteAddress: '198.51.100.10' },
      session: {
        admin: {
          id: 1,
          name: 'Robin Admin',
          email: 'admin@example.com',
          role: 'admin',
          allowedCidrs: [],
        },
      },
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    await enforceIpRestrictions(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'IP address is not allowed' });
    expect(next).not.toHaveBeenCalled();
  });

  it('destroys the session and rejects when the account has since been disabled', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });
    getAdminByIdMock.mockResolvedValue({
      id: 1,
      name: 'Robin Admin',
      email: 'admin@example.com',
      role: 'admin',
      allowedCidrs: [],
      disabled: true,
    });

    const destroy = vi.fn((cb: () => void) => cb());
    const req = {
      socket: { remoteAddress: '203.0.113.11' },
      session: {
        admin: { id: 1, name: 'Robin Admin', email: 'admin@example.com', role: 'admin', allowedCidrs: [] },
        destroy,
      },
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await enforceIpRestrictions(req, res, next);

    expect(destroy).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Session no longer valid' });
    expect(next).not.toHaveBeenCalled();
  });

  it('destroys the session and rejects when the account no longer exists', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });
    getAdminByIdMock.mockResolvedValue(null);

    const destroy = vi.fn((cb: () => void) => cb());
    const req = {
      socket: { remoteAddress: '203.0.113.11' },
      session: {
        admin: { id: 1, name: 'Robin Admin', email: 'admin@example.com', role: 'admin', allowedCidrs: [] },
        destroy,
      },
    } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();

    await enforceIpRestrictions(req, res, next);

    expect(destroy).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('session identity binding', () => {
  const uid = 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4';

  beforeEach(() => {
    vi.clearAllMocks();
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });
    getAdminByIdMock.mockResolvedValue({ id: 7, uid, name: 'Updated', email: 'new@example.test', role: 'viewer', allowedCidrs: [], disabled: false });
  });

  it.each([undefined, 'a980195e-f1a0-43cd-80c3-df8d12c17136'])('rejects legacy or reused-ID sessions with UUID %s', async sessionUid => {
    const destroy = vi.fn();
    const req = { socket: { remoteAddress: '127.0.0.1' }, session: { admin: { id: 7, uid: sessionUid }, destroy } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();
    await enforceIpRestrictions(req, res, next);
    expect(destroy).toHaveBeenCalledOnce();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.session.admin.uid).toBe(sessionUid);
  });

  it('refreshes mutable attributes without replacing the authenticated UUID', async () => {
    const req = { socket: { remoteAddress: '127.0.0.1' }, session: { admin: { id: 7, uid, name: 'Old', email: 'old@example.test', role: 'admin' } } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();
    await enforceIpRestrictions(req, res, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.session.admin).toMatchObject({ id: 7, uid, name: 'Updated', email: 'new@example.test', role: 'viewer' });
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('getTrustedClientIp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores X-Forwarded-For when no trusted proxy CIDRs are configured', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });

    const req = {
      headers: { 'x-forwarded-for': '203.0.113.50' },
      socket: { remoteAddress: '198.51.100.10' },
      ip: '203.0.113.50',
    } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('198.51.100.10');
  });

  it('honors X-Forwarded-For only when the socket peer is a trusted proxy', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '198.51.100.0/24', globalIpAllowlist: '' });

    const req = {
      headers: { 'x-forwarded-for': '203.0.113.50, 198.51.100.10' },
      socket: { remoteAddress: '198.51.100.10' },
    } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('203.0.113.50');
  });

  it('ignores X-Forwarded-For when the socket peer is not a trusted proxy', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '198.51.100.0/24', globalIpAllowlist: '' });

    const req = {
      headers: { 'x-forwarded-for': '203.0.113.50' },
      socket: { remoteAddress: '192.0.2.10' },
    } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('192.0.2.10');
  });

  it('trusts a same-host reverse proxy without configuration', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });

    const req = {
      headers: { 'x-forwarded-for': '203.0.113.50' },
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('203.0.113.50');
  });

  it('takes the nearest untrusted hop, not a forged leftmost entry', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });

    const req = {
      headers: { 'x-forwarded-for': '127.0.0.1, 10.0.0.5, 203.0.113.50' },
      socket: { remoteAddress: '127.0.0.1' },
    } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('203.0.113.50');
  });

  it('keeps a direct same-host producer as loopback', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '' });

    const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any;

    await expect(getTrustedClientIp(req)).resolves.toBe('127.0.0.1');
  });
});

describe('isLoopbackConnection', () => {
  it('is true for a direct same-host connection', () => {
    expect(isLoopbackConnection({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any)).toBe(true);
  });

  it('is false for a visitor forwarded by a same-host proxy', () => {
    expect(isLoopbackConnection({ headers: { 'x-forwarded-for': '203.0.113.50' }, socket: { remoteAddress: '127.0.0.1' } } as any)).toBe(false);
  });

  it('is false for a remote connection', () => {
    expect(isLoopbackConnection({ headers: {}, socket: { remoteAddress: '203.0.113.50' } } as any)).toBe(false);
  });
});

describe('proxies named by TRUSTED_PROXY_HOST', () => {
  const request = (peer: string) => ({
    socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': '198.51.100.7' },
  }) as never;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetTrustedProxyState();
    config.trustedProxyHosts = ['admin-gateway', 'admin-gateway.suite'];
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '192.0.2.0/24', globalIpAllowlist: '' });
    lookupMock.mockImplementation(async (host: string) => {
      if (host === 'admin-gateway') return [{ address: '172.30.0.5', family: 4 }];
      throw new Error('ENOTFOUND');
    });
    await refreshTrustedProxies();
  });
  afterEach(() => {
    config.trustedProxyHosts = [];
    resetTrustedProxyState();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('takes the client address from the named gateway and the configured ranges only', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    expect(await getTrustedClientIp(request('::ffff:172.30.0.5'))).toBe('198.51.100.7');
    expect(await getTrustedClientIp(request('192.0.2.9'))).toBe('198.51.100.7');
    expect(warn).not.toHaveBeenCalled();
    expect(await getTrustedClientIp(request('172.30.0.6'))).toBe('172.30.0.6');
    expect(await getTrustedClientIp(request('172.30.0.6'))).toBe('172.30.0.6');
    expect(warn).toHaveBeenCalledOnce();
  });

  it("tells a proxy's own address from a client's, named gateways included", async () => {
    expect(await isTrustedProxy('172.30.0.5')).toBe(true);
    expect(await isTrustedProxy('192.0.2.9')).toBe(true);
    expect(await isTrustedProxy('127.0.0.1')).toBe(true);
    expect(await isTrustedProxy('198.51.100.7')).toBe(false);
  });

  it('follows a gateway to its new address without a lookup per request', async () => {
    vi.useFakeTimers();
    await startTrustedProxyRefresh();
    expect(await getTrustedClientIp(request('172.30.0.5'))).toBe('198.51.100.7');
    lookupMock.mockResolvedValue([{ address: '172.30.0.8', family: 4 }]);
    const before = lookupMock.mock.calls.length;
    for (let i = 0; i < 5; i += 1) expect(await getTrustedClientIp(request('172.30.0.8'))).toBe('172.30.0.8');
    expect(lookupMock.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await getTrustedClientIp(request('172.30.0.8'))).toBe('198.51.100.7');
  });

  it('keeps the last addresses of a name that stops resolving, and says so once', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    lookupMock.mockImplementation(async (host: string) => {
      if (host === 'admin-gateway.suite') return [{ address: '172.30.0.9', family: 4 }];
      throw new Error('EAI_AGAIN');
    });
    await refreshTrustedProxies();
    await refreshTrustedProxies();
    // One host failing leaves the other's new address in use.
    expect(await getTrustedClientIp(request('172.30.0.5'))).toBe('198.51.100.7');
    expect(await getTrustedClientIp(request('172.30.0.9'))).toBe('198.51.100.7');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no longer resolves'), expect.objectContaining({ host: 'admin-gateway' }));
  });

  it('holds nothing up for a lookup that hangs, and does not start another', async () => {
    vi.useFakeTimers();
    lookupMock.mockReset();
    lookupMock.mockImplementation(() => new Promise(() => {}));
    const started = startTrustedProxyRefresh();
    await vi.advanceTimersByTimeAsync(2_000);
    await started;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(await getTrustedClientIp(request('172.30.0.5'))).toBe('198.51.100.7');
  });

  it('looks nothing up and trusts no name when TRUSTED_PROXY_HOST is empty', async () => {
    resetTrustedProxyState();
    config.trustedProxyHosts = [];
    lookupMock.mockClear();
    await startTrustedProxyRefresh();
    expect(lookupMock).not.toHaveBeenCalled();
    expect(await getTrustedClientIp(request('172.30.0.5'))).toBe('172.30.0.5');
  });

  it('gives one IPv6 /64 one rate limit bucket, and each IPv4 address its own', async () => {
    const key = (ip: string) => getClientRateKey({ socket: { remoteAddress: ip }, headers: {} } as never);
    expect(await key('2001:db8:1:2::1')).toBe(await key('2001:db8:1:2:ffff:1:2:3'));
    expect(await key('2001:db8:1:2::1')).not.toBe(await key('2001:db8:1:3::1'));
    expect(await key('198.51.100.7')).not.toBe(await key('198.51.100.8'));
    expect(await key('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });
});

describe('API keys and CSRF', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', globalIpAllowlist: '', csrfProtectionEnabled: true });
  });

  it('refuses a key whose creator is disabled', async () => {
    const attach = async (creatorDisabled: boolean) => {
      getApiKeyByTokenMock.mockResolvedValue({ id: 1, role: 'admin', scopes: ['*'], revokedAt: null, expiresAt: null, allowedCidrs: '', creatorDisabled });
      const authorization = 'Bearer rba_test';
      const req = { headers: { authorization }, get: () => authorization, socket: { remoteAddress: '203.0.113.9' }, path: '/', baseUrl: '/api' } as any;
      await attachApiKey(req, {} as never, vi.fn());
      return req;
    };
    expect((await attach(true)).apiKey).toBeUndefined();
    expect((await attach(true)).apiKeyAuthError).toContain('disabled');
    expect((await attach(false)).apiKey).toBeDefined();
  });

  it('holds an API key to what its creator may do now', async () => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '' });
    const attach = async (role: string, scopes: string[], creatorRole: string | null) => {
      getApiKeyByTokenMock.mockResolvedValue({ id: 1, role, scopes, revokedAt: null, expiresAt: null, allowedCidrs: [], creatorDisabled: false, creatorRole });
      const req = { headers: { authorization: 'Bearer t' }, socket: { remoteAddress: '203.0.113.9' }, session: {} } as any;
      await attachApiKey(req, {} as never, vi.fn());
      return req;
    };
    const demoted = await attach('admin', ['*'], 'editor');
    expect(demoted.apiKey.role).toBe('editor');
    expect(hasApiKeyRole(demoted, 'admin')).toBe(false);
    expect(hasApiKeyRole(demoted, 'editor')).toBe(true);
    expect(hasApiKeyScope(demoted, 'users:write')).toBe(true);
    // The key's own role is still a ceiling.
    expect((await attach('viewer', ['*'], 'editor')).apiKey.role).toBe('viewer');

    const machineScopes = ['approvals:request', 'dkim:read-key', 'logs:write', 'module-alerts:publish', 'reports:ingest', 'telemetry:write'];
    for (const scope of machineScopes) {
      expect(hasApiKeyScope(demoted, scope), scope).toBe(false);
      expect(hasApiKeyScope(await attach('viewer', [scope], 'viewer'), scope), scope).toBe(false);
      // An admin's key keeps them, as does one no administrator made.
      expect(hasApiKeyScope(await attach('viewer', [scope], 'admin'), scope), scope).toBe(true);
      expect(hasApiKeyScope(await attach('viewer', [scope], null), scope), scope).toBe(true);
    }
    expect((await attach('admin', ['*'], 'admin')).apiKey.role).toBe('admin');
    expect((await attach('admin', ['*'], null)).apiKey.role).toBe('admin');

    // A key told only "scope required" would send its owner to a page that shows the scope.
    expect(apiKeyScopeError(demoted, 'reports:ingest')).toBe(
      'API key scope reports:ingest is withheld: the administrator who created this key is no longer an admin');
    expect(apiKeyScopeError(await attach('viewer', ['dkim:read-key'], 'viewer'), 'dkim:read-key')).toContain('withheld');
    // Not said of a scope the key never had, one any role's key keeps, or a key that lost nothing.
    expect(apiKeyScopeError(await attach('viewer', ['users:read'], 'viewer'), 'reports:ingest')).toBe('API key scope required: reports:ingest');
    expect(apiKeyScopeError(await attach('viewer', ['users:read'], 'viewer'), 'users:write')).toBe('API key scope required: users:write');
    expect(apiKeyScopeError(await attach('viewer', ['users:read'], 'admin'), 'logs:write')).toBe('API key scope required: logs:write');
    expect(apiKeyScopeError({} as never, 'logs:write')).toBe('API key scope required: logs:write');
  });

  it('lets a signed-in browser sign in again without a token, and nothing else', async () => {
    const passes = async (path: string) => {
      const next = vi.fn();
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
      await csrfProtection({
        method: 'POST', baseUrl: '/api', path, headers: {}, get: () => undefined, socket: { remoteAddress: '203.0.113.9' },
        session: { admin: { id: 1 }, csrfToken: 'expected' },
      } as any, res, next);
      return next.mock.calls.length === 1;
    };
    expect(await passes('/auth/login')).toBe(true);
    expect(await passes('/setup')).toBe(true);
    expect(await passes('/users')).toBe(false);
    expect(await passes('/auth/login/other')).toBe(false);
  });
});

describe('report ingestion authentication', () => {
  const ingestKey = (creatorRole: string | null = 'admin') => ({
    id: 1, role: 'viewer', scopes: ['reports:ingest'], revokedAt: null, expiresAt: null, allowedCidrs: [], creatorRole,
  });
  const ask = async (
    check: typeof requireIngestionAuth,
    cfg: Record<string, unknown>,
    request: Record<string, unknown> = {},
  ) => {
    getConfigMock.mockResolvedValue({ trustedProxyCidrs: '', ingestionAllowedCidrs: '', ingestionAuthRequired: true, ...cfg });
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    await check({ headers: {}, socket: { remoteAddress: '203.0.113.9' }, ...request } as any, res, next);
    return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0], error: res.json.mock.calls[0]?.[0]?.error };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // hashSecret is the identity in this file.
    getConfigValueMock.mockImplementation(async (key: string) => (key === 'ingestionSecretHash' ? 'right' : null));
  });

  it.each([
    ['requireIngestionAuth', requireIngestionAuth],
    ['requireIngestionCredential', requireIngestionCredential],
  ])('%s takes an ingestion network, a reports:ingest key or the secret, and nothing else', async (_name, check) => {
    expect(await ask(check, {})).toEqual({ passed: false, status: 401, error: 'Report ingestion authentication required' });
    expect((await ask(check, { ingestionAllowedCidrs: '203.0.113.0/24' })).passed).toBe(true);
    expect((await ask(check, { ingestionAllowedCidrs: '198.51.100.0/24' })).passed).toBe(false);
    expect((await ask(check, {}, { apiKey: ingestKey() })).passed).toBe(true);
    expect((await ask(check, {}, { apiKey: { ...ingestKey(), scopes: ['reports:read'] } })).passed).toBe(false);
    expect((await ask(check, {}, { apiKey: { ...ingestKey(), revokedAt: new Date() } })).passed).toBe(false);
    expect((await ask(check, {}, { headers: { 'x-robin-admin-ingest-secret': 'right' } })).passed).toBe(true);
    expect((await ask(check, {}, { headers: { 'x-robin-admin-ingest-secret': 'wrong' } })).passed).toBe(false);
    expect((await ask(check, {}, { headers: { 'x-robin-admin-ingest-secret': ['right'] } })).passed).toBe(false);
  });

  it('takes no secret while none is stored', async () => {
    getConfigValueMock.mockResolvedValue(null);
    expect((await ask(requireIngestionCredential, {}, { headers: { 'x-robin-admin-ingest-secret': '' } })).passed).toBe(false);
    expect((await ask(requireIngestionAuth, {}, { headers: { 'x-robin-admin-ingest-secret': '' } })).passed).toBe(false);
  });

  it('opens the report routes, but not the ones that train the filter, when authentication is turned off', async () => {
    const off = { ingestionAuthRequired: false };
    expect((await ask(requireIngestionAuth, off)).passed).toBe(true);
    expect(await ask(requireIngestionCredential, off)).toEqual({ passed: false, status: 401, error: 'Report ingestion authentication required' });
    // What passes with it on still does.
    expect((await ask(requireIngestionCredential, off, { apiKey: ingestKey() })).passed).toBe(true);
    expect((await ask(requireIngestionCredential, off, { headers: { 'x-robin-admin-ingest-secret': 'right' } })).passed).toBe(true);
    expect((await ask(requireIngestionCredential, { ...off, ingestionAllowedCidrs: '203.0.113.0/24' })).passed).toBe(true);
  });

  it('tells a key whose creator is no longer an admin why it is refused', async () => {
    const refused = await ask(requireIngestionAuth, {}, { apiKey: ingestKey('editor') });
    expect(refused).toMatchObject({ passed: false, status: 401 });
    expect(refused.error).toContain('reports:ingest is withheld');
    // Its secret still passes.
    expect((await ask(requireIngestionAuth, {}, { apiKey: ingestKey('editor'), headers: { 'x-robin-admin-ingest-secret': 'right' } })).passed).toBe(true);
  });

  it('hands a failure to read the settings to the error handler', async () => {
    getConfigMock.mockRejectedValue(new Error('database down'));
    const next = vi.fn();
    await requireIngestionCredential({ headers: {}, socket: { remoteAddress: '203.0.113.9' } } as any, {} as never, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'database down' }));
  });
});
