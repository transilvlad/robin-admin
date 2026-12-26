/**
 * Admin accounts, their keys and sign-in locks against a REAL Postgres.
 * Skipped by default; run like the other *.integration.test.ts files.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closePool, pool, query } from '../connection.js';
import { initializeSchema } from '../schema.js';
import { SessionStore } from '../../services/session-store.js';
import { createFirstAdmin, deleteAdmin, resetAdminPasswordWithRecoveryToken, updateAdmin } from './admins.js';
import {
  countRecentFailedLogins, dkimKeyReaderUsedRecently, getAccountLoginPressure, getActiveLoginLock, getApiKeyByToken, hashSecret, listApiKeys,
  listUsableApiKeyNames, recordLoginAttempt,
} from './security.js';

async function addAdmin(email: string, role = 'admin'): Promise<number> {
  return (await query<{ id: number }>(
    `INSERT INTO admins (name, email, password_hash, role) VALUES ('Test', $1, 'hash', $2) RETURNING id`, [email, role],
  )).rows[0].id;
}
async function addKey(token: string, createdBy: number): Promise<void> {
  await query(
    `INSERT INTO admin_api_keys (name, key_prefix, key_hash, role, scopes, created_by) VALUES ('Test key', left($1, 12), $1, 'admin', '{*}', $2)`,
    [hashSecret(token), createdBy],
  );
}
async function addRecoveryToken(adminId: number, hash: string): Promise<void> {
  await query(
    `INSERT INTO admin_password_recovery_tokens (admin_id, token_hash, expires_at) VALUES ($1, $2, CURRENT_TIMESTAMP + INTERVAL '5 minutes')`,
    [adminId, hash],
  );
}

describe.skipIf(process.env.ROLLUP_IT_DB !== '1')('admin accounts (integration)', () => {
  // The last-admin rules look at the whole table, so it starts empty here.
  beforeAll(async () => { await initializeSchema(); await query('DELETE FROM admins'); });
  afterEach(async () => {
    await query('DELETE FROM admin_api_keys');
    await query('DELETE FROM admins');
    await query('DELETE FROM admin_login_attempts');
    await query("DELETE FROM session WHERE sid = 'admins-it'");
  });
  afterAll(async () => { await closePool(); });

  it('creates one first admin when setups arrive together', async () => {
    const created = await Promise.all(Array.from({ length: 6 }, (_, i) => createFirstAdmin('First', `first-${i}@example.test`, 'hash')));
    expect(created.filter(Boolean)).toHaveLength(1);
    expect((await query('SELECT id FROM admins')).rows).toHaveLength(1);
  });

  it('keeps one enabled admin when the last two remove each other', async () => {
    const [a, b] = [await addAdmin('a@example.test'), await addAdmin('b@example.test')];
    const results = await Promise.allSettled([updateAdmin(a, { disabled: true }), deleteAdmin(b)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await query("SELECT id FROM admins WHERE role = 'admin' AND NOT disabled")).rows).toHaveLength(1);
  });

  it('ends an admin\'s API keys with the account', async () => {
    await addAdmin('other@example.test');
    const id = await addAdmin('leaver@example.test');
    await addKey('it-token', id);
    expect((await getApiKeyByToken('it-token'))?.creatorDisabled).toBe(false);
    await updateAdmin(id, { disabled: true });
    expect((await getApiKeyByToken('it-token'))?.creatorDisabled).toBe(true);
    expect(await deleteAdmin(id)).toEqual({ deleted: true, revokedApiKeys: ['Test key'] });
    expect((await query('SELECT revoked_at FROM admin_api_keys')).rows[0].revoked_at).not.toBeNull();
  });

  it('gives an admin\'s API keys the creator\'s current role, and marks the limited ones', async () => {
    await addAdmin('other@example.test');
    const id = await addAdmin('demoted@example.test');
    await addKey('it-token', id);
    expect((await getApiKeyByToken('it-token'))?.creatorRole).toBe('admin');
    expect((await listApiKeys())[0].limitedToRole).toBeUndefined();
    await updateAdmin(id, { role: 'viewer' });
    expect(await getApiKeyByToken('it-token')).toMatchObject({ role: 'admin', creatorRole: 'viewer', creatorDisabled: false });
    expect((await listApiKeys())[0].limitedToRole).toBe('viewer');
    await query("UPDATE admin_api_keys SET scopes = '{dkim:read-key}', last_used_at = NOW()");
    expect(await dkimKeyReaderUsedRecently()).toBe(false);
    await updateAdmin(id, { role: 'admin' });
    expect(await dkimKeyReaderUsedRecently()).toBe(true);
    await query('UPDATE admin_api_keys SET created_by = NULL');
    expect((await getApiKeyByToken('it-token'))?.creatorRole).toBeNull();
  });

  it('names a creator\'s usable keys, and marks usable keys nobody created', async () => {
    const id = await addAdmin('owner@example.test');
    await addKey('it-owned', id);
    await addKey('it-revoked', id);
    await query('UPDATE admin_api_keys SET revoked_at = NOW() WHERE key_hash = $1', [hashSecret('it-revoked')]);
    expect(await listUsableApiKeyNames(id)).toEqual(['Test key']);
    const add = (name: string, prefix: string, expires: string | null) => query(
      `INSERT INTO admin_api_keys (name, key_prefix, key_hash, role, scopes, expires_at) VALUES ($1, $2, $1, 'viewer', '{reports:read}', $3)`,
      [name, prefix, expires],
    );
    await add('orphan', 'rba_x', null);
    await add('expired orphan', 'rba_y', '2020-01-01');
    await add('suite reader', 'boot_x', null);
    expect((await listApiKeys()).filter((key) => key.ownerless).map((key) => key.name)).toEqual(['orphan']);
  });

  it('takes recent use of a key that only reads DKIM keys as a sign of a signing Robin', async () => {
    const seen = async (scopes: string[], usedDaysAgo: number | null, revoked = false) => {
      await query('DELETE FROM admin_api_keys');
      await query(
        `INSERT INTO admin_api_keys (name, key_prefix, key_hash, role, scopes, last_used_at, revoked_at)
         VALUES ('reader', 'boot_x', 'reader', 'viewer', $1, NOW() - $2::int * INTERVAL '1 day', CASE WHEN $3 THEN NOW() END)`,
        [scopes, usedDaysAgo, revoked],
      );
      return dkimKeyReaderUsedRecently();
    };
    expect(await seen(['dkim:read-key'], 6)).toBe(true);
    expect(await seen(['dkim:read-key'], 8)).toBe(false);
    expect(await seen(['dkim:read-key'], null)).toBe(false);
    expect(await seen(['dkim:read-key'], 0, true)).toBe(false);
    expect(await seen(['dkim:read-key', 'reports:read'], 0)).toBe(false);
  });

  it('counts an IPv6 /64 as one address for failures and locks', async () => {
    const email = 'v6@example.test';
    const fail = (ipAddress: string, lockedUntil: Date | null = null) => recordLoginAttempt({ email, ipAddress, success: false, lockedUntil });
    await fail('2001:db8:1:2::1');
    await fail('2001:db8:1:2:aaaa::1', new Date(Date.now() + 60_000));
    // A row from before the upgrade has no key of its own.
    await query("INSERT INTO admin_login_attempts (email, ip_address, success) VALUES ($1, '198.51.100.9', false)", [email]);
    const count = (ipAddress: string) => countRecentFailedLogins({ email, ipAddress, windowMinutes: 15 });
    expect(await count('2001:db8:1:2:bbbb::9')).toEqual({ byEmail: 2, byIp: 2 });
    expect(await count('2001:db8:1:3::1')).toEqual({ byEmail: 0, byIp: 0 });
    expect(await count('198.51.100.9')).toEqual({ byEmail: 1, byIp: 1 });
    expect(await getActiveLoginLock(email, '2001:db8:1:2:cccc::7')).not.toBeNull();
    expect(await getActiveLoginLock(email, '2001:db8:1:3::1')).toBeNull();
    expect(await getActiveLoginLock(email, '198.51.100.9')).toBeNull();
  });

  it('adds up an account\'s wrong passwords from every address, and knows where it signs in from', async () => {
    const email = 'pressure@example.test';
    for (let i = 1; i <= 3; i += 1) await recordLoginAttempt({ email, ipAddress: `203.0.113.${i}`, success: false });
    await recordLoginAttempt({ email, ipAddress: '203.0.113.1', success: false, failureReason: 'locked' });
    await recordLoginAttempt({ email, ipAddress: '2001:db8:9:9::1', success: true });
    expect(await getAccountLoginPressure({ email, ipAddress: '203.0.113.50', windowMinutes: 15 })).toEqual({ failures: 3, knownAddress: false });
    expect(await getAccountLoginPressure({ email, ipAddress: '2001:db8:9:9::2', windowMinutes: 15 })).toEqual({ failures: 3, knownAddress: true });
  });

  it('ends every other recovery link on a reset, a new password, a new email and disabling', async () => {
    const id = await addAdmin('links@example.test', 'viewer');
    await addRecoveryToken(id, 'it-link-1');
    await addRecoveryToken(id, 'it-link-2');
    expect(await resetAdminPasswordWithRecoveryToken('it-link-1', 'new-hash')).not.toBeNull();
    expect(await resetAdminPasswordWithRecoveryToken('it-link-2', 'other-hash')).toBeNull();
    for (const [link, change] of [['it-link-3', { passwordHash: 'h' }], ['it-link-4', { email: 'moved@example.test' }], ['it-link-5', { disabled: true }]] as const) {
      await addRecoveryToken(id, link);
      await updateAdmin(id, change);
      await updateAdmin(id, { disabled: false });
      expect(await resetAdminPasswordWithRecoveryToken(link, 'other-hash')).toBeNull();
    }
  });

  it('locks an account for the failing address only, unless the address itself is locked', async () => {
    const until = new Date(Date.now() + 60_000);
    const fail = (email: string, ipAddress: string, locksIp: boolean) =>
      recordLoginAttempt({ email, ipAddress, success: false, failureReason: 'test', lockedUntil: until, locksIp } as never);
    await fail('owner@example.test', '203.0.113.1', false);
    expect(await getActiveLoginLock('owner@example.test', '203.0.113.1')).toMatchObject({ locksIp: false });
    expect(await getActiveLoginLock('owner@example.test', '203.0.113.2')).toBeNull();
    expect(await getActiveLoginLock('other@example.test', '203.0.113.1')).toBeNull();
    await fail('any@example.test', '203.0.113.3', true);
    expect(await getActiveLoginLock('owner@example.test', '203.0.113.3')).toMatchObject({ locksIp: true });
    expect(await countRecentFailedLogins({ email: 'owner@example.test', ipAddress: '203.0.113.2', windowMinutes: 5 } as never))
      .toMatchObject({ byEmail: 0, byIp: 0 });
  });

  it('does not bring back a session deleted while a request was using it', async () => {
    const store = new SessionStore(pool);
    try {
      await query("INSERT INTO session (sid, sess, expire) VALUES ('admins-it', $1, CURRENT_TIMESTAMP + INTERVAL '1 hour')",
        [JSON.stringify({ cookie: { originalMaxAge: 3_600_000 }, admin: { id: 1 } })]);
      const data = await new Promise<never>((resolve, reject) => {
        store.get('admins-it', (error, found) => { if (error) reject(error as Error); else resolve(found as never); });
      });
      const save = () => new Promise<void>((resolve, reject) => {
        store.set('admins-it', data, (error) => { if (error) reject(error as Error); else resolve(); });
      });
      await save();
      expect((await query("SELECT sid FROM session WHERE sid = 'admins-it' AND expire > CURRENT_TIMESTAMP")).rows).toHaveLength(1);
      await query("DELETE FROM session WHERE sid = 'admins-it'");
      await save();
      expect((await query("SELECT sid FROM session WHERE sid = 'admins-it'")).rows).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});
