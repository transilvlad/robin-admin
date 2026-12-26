import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as aliases from '../db/queries/aliases.js';
import * as users from '../db/queries/users.js';
import { logAudit } from '../middleware/audit.js';
import { coversAddress, expandAdminAddresses } from '../middleware/admin-mailbox-guard.js';
import aliasRoutes from './aliases.js';
import userRoutes from './users.js';

vi.mock('../middleware/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../middleware/mailboxes.js', () => ({ requireMailboxBackend: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../middleware/audit.js', async (original) => ({
  ...await original<typeof import('../middleware/audit.js')>(), logAudit: vi.fn(),
}));
vi.mock('../db/queries/admins.js', () => ({ listAdminLoginEmails: vi.fn(async () => ['boss+ops@example.test']) }));
vi.mock('../db/queries/aliases.js');
vi.mock('../db/queries/users.js', async (original) => ({
  ...await original<typeof import('../db/queries/users.js')>(),
  createUser: vi.fn(), deleteUser: vi.fn(), getUserById: vi.fn(), getUserByEmail: vi.fn(), updateUser: vi.fn(),
}));

let server: Server;
let base: string;
let identity: Record<string, unknown>;
// Where mail for an address goes next, as the mail tables would say.
let routes: Record<string, string[]>;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, identity); next(); });
  app.use('/users', userRoutes);
  app.use('/aliases', aliasRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

const session = (role: string) => ({ session: { admin: { id: 1, role } } });
beforeEach(() => {
  vi.clearAllMocks();
  identity = session('editor');
  vi.mocked(users.getUserById).mockImplementation(async (id) => ({ id, email: id === 1 ? 'Boss@example.test' : 'user@example.test' }));
  vi.mocked(users.getUserByEmail).mockResolvedValue(null);
  vi.mocked(users.createUser).mockImplementation(async (email) => ({ id: 9, email }));
  vi.mocked(users.updateUser).mockImplementation(async (id, updates) => ({ id, email: updates.email ?? 'user@example.test' }));
  routes = {};
  vi.mocked(aliases.listMailRoutes).mockImplementation(async (addresses) =>
    addresses.flatMap((address) => (routes[address] ?? []).map((destination) => ({ address, destination }))));
  for (const get of [aliases.getAliasById, aliases.getAutoAliasById]) {
    vi.mocked(get).mockImplementation(async (id: number) => ({ id, source: id === 1 ? 'boss@example.test' : 'info@example.test', destination: 'user@example.test' }) as never);
  }
  for (const write of [aliases.createAlias, aliases.createAutoAlias, aliases.updateAlias, aliases.updateAutoAlias]) {
    vi.mocked(write).mockResolvedValue({ id: 9, source: 'x', destination: 'y' } as never);
  }
});

const call = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
const PASSWORD = 'test-mailbox-pass-1';

describe('mailboxes that receive an administrator\'s recovery mail', () => {
  const changes: Array<[string, string, unknown?]> = [
    ['PUT', '/users/1', { password: PASSWORD }],
    ['PUT', '/users/1', { email: 'other@example.test' }],
    ['PUT', '/users/2', { email: 'boss@example.test' }],
    ['DELETE', '/users/1'],
    ['POST', '/users', { email: 'boss@example.test', password: PASSWORD }],
    ['POST', '/aliases', { source: 'Boss@Example.test', destination: 'user@example.test' }],
    ['PUT', '/aliases/1', { destination: 'user@example.test' }],
    ['PUT', '/aliases/2', { source: 'boss@example.test' }],
    ['DELETE', '/aliases/1'],
    ['POST', '/aliases/auto', { source: '%@example.test', destination: 'user@example.test' }],
    ['PUT', '/aliases/auto/2', { source: '@example.test' }],
    ['DELETE', '/aliases/auto/1'],
  ];

  it.each(changes)('refuses %s %s to an editor and allows it to an admin', async (method, path, body) => {
    expect((await call(method, path, body)).status).toBe(403);
    expect(logAudit).not.toHaveBeenCalled();
    identity = { apiKey: { role: 'editor', revokedAt: null, expiresAt: null, scopes: ['*'] } };
    expect((await call(method, path, body)).status).toBe(403);
    identity = session('admin');
    expect((await call(method, path, body)).ok).toBe(true);
  });

  it('leaves every other mailbox and alias to editors', async () => {
    expect((await call('PUT', '/users/2', { password: PASSWORD })).status).toBe(200);
    expect((await call('DELETE', '/users/2')).status).toBe(200);
    expect((await call('POST', '/aliases', { source: 'sales@example.test', destination: 'user@example.test' })).status).toBe(201);
    // Changing nothing about who gets the mail stays open too.
    expect((await call('PUT', '/users/1', { email: 'boss@example.test', uid: 5000 })).status).toBe(200);
  });

  // Mail for boss@example.test is passed on to final@corp.test in each of these ways.
  const chains: Array<[string, Record<string, string[]>]> = [
    ['an alias', { 'boss@example.test': ['Final@corp.test'] }],
    ['a chain of two aliases', { 'boss@example.test': ['middle@example.test'], 'middle@example.test': ['final@corp.test'] }],
    ['a list of destinations', { 'boss@example.test': ['someone@else.test, final@corp.test'] }],
    ['a domain alias', { 'boss@example.test': ['%@corp.test'], 'boss@corp.test': ['final@corp.test'] }],
    ['a domain alias of the @domain kind', { 'boss@example.test': ['@corp.test'], 'boss@corp.test': ['final@corp.test'] }],
    ['a tagged destination', { 'boss@example.test': ['final+admin@corp.test'] }],
    ['a loop with a way out', { 'boss@example.test': ['middle@example.test'], 'middle@example.test': ['boss@example.test', 'final@corp.test'] }],
  ];
  const takeovers: Array<[string, string, unknown?]> = [
    ['PUT', '/users/7', { password: PASSWORD }],
    ['PUT', '/users/7', { email: 'moved@corp.test' }],
    ['PUT', '/users/2', { email: 'final@corp.test' }],
    ['DELETE', '/users/7'],
    ['POST', '/users', { email: 'final@corp.test', password: PASSWORD }],
    ['POST', '/aliases', { source: 'final@corp.test', destination: 'user@example.test' }],
    ['PUT', '/aliases/7', { destination: 'user@example.test' }],
    ['PUT', '/aliases/2', { source: 'final@corp.test' }],
    ['DELETE', '/aliases/7'],
    ['POST', '/aliases/auto', { source: 'fin%@corp.test', destination: 'user@example.test' }],
    ['PUT', '/aliases/auto/7', { destination: 'user@example.test' }],
  ];
  it.each(chains)('follows %s to the mailbox that gets the mail', async (_name, chain) => {
    routes = chain;
    vi.mocked(users.getUserById).mockImplementation(async (id) => ({ id, email: id === 7 ? 'final@corp.test' : 'user@example.test' }));
    for (const get of [aliases.getAliasById, aliases.getAutoAliasById]) {
      vi.mocked(get).mockImplementation(async (id: number) => ({ id, source: id === 7 ? 'final@corp.test' : 'info@example.test', destination: 'x@corp.test' }) as never);
    }
    for (const who of [session('editor'), { apiKey: { role: 'editor', revokedAt: null, expiresAt: null, scopes: ['*'] } }]) {
      identity = who;
      for (const [method, path, body] of takeovers) expect((await call(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await call('PUT', '/users/2', { password: PASSWORD })).status).toBe(200);
    identity = session('admin');
    for (const [method, path, body] of takeovers) expect((await call(method, path, body)).ok, `${method} ${path}`).toBe(true);
  });

  it('refuses a change to the extra columns of such a mailbox', async () => {
    vi.mocked(users.getUserById).mockResolvedValue({ id: 1, email: 'boss@example.test', extra: { forward: 'a@example.test' } });
    expect((await call('PUT', '/users/1', { extra: { forward: 'user@example.test' } })).status).toBe(403);
    expect((await call('PUT', '/users/1', { extra: { forward: 'a@example.test' } })).status).toBe(200);
  });

  it('counts every address as protected when the aliases lead too far', async () => {
    vi.mocked(aliases.listMailRoutes).mockImplementation(async ([address]) => [{ address, destination: `x${address}` }]);
    expect(await expandAdminAddresses(['boss@example.test'])).toBeNull();
    expect((await call('PUT', '/users/2', { password: PASSWORD })).status).toBe(403);
    vi.mocked(aliases.listMailRoutes).mockImplementation(async ([address]) =>
      Array.from({ length: 1_001 }, (_, i) => ({ address, destination: `u${i}@example.test` })));
    expect(await expandAdminAddresses(['boss@example.test'])).toBeNull();
    identity = session('admin');
    expect((await call('PUT', '/users/2', { password: PASSWORD })).status).toBe(200);
  });

  it('takes an underscore in a mailbox or an alias for itself', async () => {
    routes = { 'boss@example.test': ['john.smith@corp.test'] };
    vi.mocked(users.getUserById).mockResolvedValue({ id: 5, email: 'john_smith@corp.test' });
    expect((await call('PUT', '/users/5', { password: PASSWORD })).status).toBe(200);
    expect((await call('POST', '/aliases', { source: 'john_smith@corp.test', destination: 'user@example.test' })).status).toBe(201);
    expect((await call('POST', '/aliases/auto', { source: 'john_smith@corp.test', destination: 'user@example.test' })).status).toBe(403);
  });

  it('knows the sources that decide where mail for an address goes', () => {
    const protectedAddresses = ['boss+ops@example.test', 'boss@example.test'];
    for (const source of ['boss+ops@example.test', 'Boss@example.test', 'boss', '@example.test']) {
      expect(coversAddress(source, protectedAddresses), source).toBe(true);
    }
    for (const pattern of ['%@example.test', 'b_ss@example.test', '%', 'b%s%@ex%', 'boss@example.test%']) {
      expect(coversAddress(pattern, protectedAddresses, true), pattern).toBe(true);
      expect(coversAddress(pattern, protectedAddresses), pattern).toBe(false);
    }
    for (const source of ['boss@other.test', 'bos@example.test', '%@other.test', '@other.test', 'john_smith@example.test', '_boss@example.test', '']) {
      expect(coversAddress(source, protectedAddresses, true), source).toBe(false);
    }
  });
});

describe('mailbox input', () => {
  it.each(['a/../b@example.test', 'a..b@example.test', '../x@example.test', 'a b@example.test', 'a@b@example.test', 'user@example', 'a\u0000@example.test', { a: 1 }])(
    'refuses the address %j', async (email) => {
      expect((await call('POST', '/users', { email, password: PASSWORD })).status).toBe(400);
      expect((await call('PUT', '/users/2', { email })).status).toBe(400);
      expect(users.createUser).not.toHaveBeenCalled();
      expect(users.updateUser).not.toHaveBeenCalled();
    });

  it('refuses an empty password and audits that one was set', async () => {
    for (const password of ['', null, 5]) expect((await call('PUT', '/users/2', { password })).status).toBe(400);
    expect(users.updateUser).not.toHaveBeenCalled();
    await call('PUT', '/users/2', { password: PASSWORD });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'user.update', expect.objectContaining({
      newValues: { email: 'user@example.test', passwordChanged: true },
    }));
  });

  it('keeps a mailbox with an older address editable', async () => {
    vi.mocked(users.getUserById).mockResolvedValue({ id: 3, email: 'old/name@example.test' });
    expect((await call('PUT', '/users/3', { email: 'old/name@example.test', password: PASSWORD })).status).toBe(200);
  });

  it('says that deleting and renaming leave the mail in place', async () => {
    expect((await (await call('DELETE', '/users/2')).json()).message).toContain('stored mail is kept');
    expect((await (await call('PUT', '/users/2', { email: 'new@example.test' })).json()).message).toContain('stays under the old address');
  });
});
