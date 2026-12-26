/**
 * Access is never given or widened without its audit entry, and never kept for
 * want of one, against a REAL Postgres.
 * Skipped by default; run like the other *.integration.test.ts files.
 */
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import session from 'express-session';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closePool, pool, query } from '../db/connection.js';
import { getSetupSessionId, initializeSchema } from '../db/schema.js';
import { getAdminByEmail, getAdminById } from '../db/queries/admins.js';
import { updateConfig } from '../db/queries/config.js';
import { hashEmailToken } from '../db/queries/email.js';
import { provisionApiKey } from '../db/queries/security.js';
import { attachApiKey } from '../middleware/security.js';
import adminRoutes from './admins.js';
import apiKeyRoutes from './api-keys.js';
import { approvalRoutes } from './approvals.js';
import authRoutes from './auth.js';
import { beaconProfileRoutes, beaconRoutes } from './beacon.js';
import { hostSecurityRoutes } from './host-security.js';
import profileRoutes from './profile.js';
import setupRoutes from './setup.js';
import { sshAccessProfileRoutes, sshAccessRoutes } from './ssh-access.js';

type Reply = { status: number; body: any };
type Send = (path: string, method: string, input?: unknown, headers?: Record<string, string>) => Promise<Reply>;

const PASSWORD = 'First-Password-1234';
const TABLES = [
  'admins', 'admin_api_keys', 'admin_password_recovery_tokens', 'session', 'ssh_access_grants',
  'beacon_authorizations', 'beacon_devices', 'host_security_known_addresses', 'approval_requests',
];

describe.skipIf(process.env.ROLLUP_IT_DB !== '1')('access and its audit entry (integration)', () => {
  let base: string;
  let listener: Server;
  let admin: Send;
  let user: Send;
  let adminId: number;
  let userId: number;

  /** Every row that decides who has access; when a key was last used does not. */
  async function access(): Promise<Record<string, unknown>> {
    const state: Record<string, unknown> = {};
    for (const table of TABLES) state[table] = (await query(`SELECT to_jsonb(t) - 'last_used_at' - 'last_used_ip' AS row FROM ${table} t ORDER BY 1`)).rows;
    return state;
  }

  async function withoutAudit<T>(action: string, run: () => Promise<T>): Promise<T> {
    await query('INSERT INTO access_audit_it_refused VALUES ($1)', [action]);
    try {
      return await run();
    } finally {
      await query('DELETE FROM access_audit_it_refused');
    }
  }

  const entries = async (action: string) => (await query<{ admin_id: number; entity_id: string; old_values: any; new_values: any }>(
    'SELECT admin_id, entity_id, old_values, new_values FROM admin_audit_log WHERE action = $1 ORDER BY id', [action])).rows;

  /** The request fails and changes nothing while its entry can't be written, and writes one entry once it can. */
  async function needsAudit(action: string, status: number, error: string, request: () => Promise<Reply>) {
    const before = { access: await access(), entries: (await entries(action)).length };
    const refused = await withoutAudit(action, request);
    expect(refused).toMatchObject({ status: 500, body: { success: false, error } });
    expect(await access()).toEqual(before.access);
    expect(await entries(action)).toHaveLength(before.entries);

    const reply = await request();
    expect(reply.status).toBe(status);
    expect(await access()).not.toEqual(before.access);
    const written = await entries(action);
    expect(written).toHaveLength(before.entries + 1);
    return { reply, entry: written.at(-1)! };
  }

  const send: Send = async (path, method, input, headers = {}) => {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.7', ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  };

  async function signedIn(id: number): Promise<Send> {
    const response = await fetch(`${base}/test/session/${id}`, { method: 'POST' });
    const Cookie = response.headers.get('set-cookie')!.split(';')[0];
    return (path, method, input) => send(path, method, input, { Cookie });
  }

  async function addSession(sid: string, id: number) {
    await query(`INSERT INTO session (sid, sess, expire) VALUES ($1, $2, CURRENT_TIMESTAMP + interval '1 hour')`,
      [sid, JSON.stringify({ admin: { id } })]);
  }
  const hasSession = async (sid: string) => (await query('SELECT 1 FROM session WHERE sid = $1', [sid])).rows.length > 0;

  beforeAll(async () => {
    await initializeSchema();
    await query('DELETE FROM admins');
    // The setup ID is made when there is no admin yet.
    await initializeSchema();
    await query('CREATE TABLE access_audit_it_refused (action TEXT NOT NULL)');
    await query(`CREATE FUNCTION access_audit_it_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM access_audit_it_refused r WHERE r.action = NEW.action) THEN
        RAISE EXCEPTION 'audit log is not writable';
      END IF;
      RETURN NEW;
    END $$`);
    await query(`CREATE TRIGGER access_audit_it BEFORE INSERT ON admin_audit_log
      FOR EACH ROW EXECUTE FUNCTION access_audit_it_refuse()`);

    const app = express();
    app.use(express.json(), session({ secret: 'access-audit-integration-only-secret', resave: false, saveUninitialized: false }));
    app.post('/test/session/:id', async (req, res) => {
      const found = (await getAdminById(Number(req.params.id)))!;
      req.session.admin = { id: found.id, uid: found.uid, name: found.name, email: found.email, role: found.role };
      res.json({});
    });
    app.get('/test/session', (req, res) => { res.json(req.session.admin); });
    app.use('/setup', setupRoutes);
    app.use('/auth', authRoutes);
    app.use('/admins', adminRoutes);
    app.use('/profile/ssh-access', sshAccessProfileRoutes);
    app.use('/profile/beacon-devices', beaconProfileRoutes);
    app.use('/profile', profileRoutes);
    app.use('/api-keys', apiKeyRoutes);
    app.use('/ssh-access', sshAccessRoutes);
    app.use('/security', hostSecurityRoutes);
    app.use('/beacon', beaconRoutes);
    app.use('/api/approvals', attachApiKey, approvalRoutes);
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ success: false, error: error.message });
    });
    listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    if (listener) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await updateConfig({ beaconLoginApproval: 'off' });
    await query('DROP TRIGGER IF EXISTS access_audit_it ON admin_audit_log');
    await query('DROP FUNCTION IF EXISTS access_audit_it_refuse');
    await query('DROP TABLE IF EXISTS access_audit_it_refused');
    await query('DELETE FROM admin_api_keys');
    await query('DELETE FROM session');
    await query("DELETE FROM host_security_known_addresses WHERE network <<= '203.0.113.0/24'");
    await query('DELETE FROM admins');
    await closePool();
  });

  it('creates the first admin, whose setup ID works until then', async () => {
    const { entry } = await needsAudit('admin.create', 201, 'Setup failed', () => send('/setup', 'POST', {
      setupId: getSetupSessionId(), name: 'First', email: 'access-first@example.test', password: PASSWORD,
    }));
    adminId = (await getAdminByEmail('access-first@example.test'))!.id;
    expect(entry).toMatchObject({ admin_id: adminId, new_values: { role: 'admin', firstSetup: true } });
    admin = await signedIn(adminId);
  });

  it('creates an admin', async () => {
    const { reply, entry } = await needsAudit('admin.create', 201, 'Failed to create admin', () => admin('/admins', 'POST', {
      name: 'User', email: 'access-user@example.test', password: PASSWORD, role: 'viewer',
    }));
    userId = reply.body.data.id;
    expect(entry).toMatchObject({ admin_id: adminId, entity_id: String(userId), new_values: { role: 'viewer' } });
  });

  it('gives an admin a role, a password, an email or other addresses, and enables one', async () => {
    const link = 'access-audit-old-link';
    await query(`INSERT INTO admin_password_recovery_tokens (admin_id, token_hash, expires_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP + interval '5 minutes')`, [userId, hashEmailToken(link)]);
    await addSession('access-user-session', userId);
    const update = (input: object) => needsAudit('admin.update', 200, 'Failed to update admin', () => admin(`/admins/${userId}`, 'PUT', input));

    expect((await update({ role: 'editor' })).entry).toMatchObject({ old_values: { role: 'viewer' }, new_values: { role: 'editor' } });
    // The new password ends the user's sessions and links only together with its entry.
    expect((await update({ password: 'Second-Password-1234' })).entry.new_values).toMatchObject({ passwordChanged: true });
    expect(await hasSession('access-user-session')).toBe(false);
    await update({ email: 'access-renamed@example.test' });
    await update({ allowedCidrs: ['0.0.0.0/0'] });
    // Disabling along with a new password is more than removing access.
    await update({ disabled: true, password: 'Third-Password-1234' });
    await update({ disabled: false });
  });

  it('disables or demotes an admin even when that cannot be audited', async () => {
    const remove = async (input: object) => {
      await addSession('access-user-session', userId);
      const count = (await entries('admin.update')).length;
      expect((await withoutAudit('admin.update', () => admin(`/admins/${userId}`, 'PUT', input))).status).toBe(200);
      expect(await entries('admin.update')).toHaveLength(count);
    };
    // The form sends every field along.
    await remove({ name: 'User', email: 'access-renamed@example.test', role: 'viewer', allowedCidrs: ['0.0.0.0/0'], disabled: false });
    expect(await getAdminById(userId)).toMatchObject({ role: 'viewer', disabled: false });
    await query('DELETE FROM session');
    await remove({ disabled: true });
    expect(await getAdminById(userId)).toMatchObject({ disabled: true });
    expect(await hasSession('access-user-session')).toBe(false);

    const count = (await entries('admin.update')).length;
    expect((await admin(`/admins/${userId}`, 'PUT', { disabled: false })).status).toBe(200);
    expect((await admin(`/admins/${userId}`, 'PUT', { disabled: true })).status).toBe(200);
    expect(await entries('admin.update')).toHaveLength(count + 2);
    expect((await admin(`/admins/${userId}`, 'PUT', { disabled: false })).status).toBe(200);
  });

  it('refuses to demote or disable an admin without an entry when the request also gives something', async () => {
    const setUser = (input: object) => admin(`/admins/${userId}`, 'PUT', input);
    const update = (input: object) => needsAudit('admin.update', 200, 'Failed to update admin', () => setUser(input));
    const start = { role: 'editor', email: 'access-renamed@example.test', allowedCidrs: ['192.0.2.0/24'], disabled: false };
    for (const [from, input] of [
      [start, { role: 'viewer', email: 'access-other@example.test' }],
      [start, { role: 'viewer', allowedCidrs: ['0.0.0.0/0'] }],
      [{ ...start, disabled: true }, { role: 'viewer', disabled: false }],
      [start, { role: 'admin', disabled: true }],
    ]) {
      expect((await setUser(from)).status).toBe(200);
      await update(input);
    }
    // The only other admin is this one, so it counts as the last until it is enabled.
    expect((await setUser({ disabled: false })).status).toBe(200);
    expect((await setUser({ ...start, role: 'viewer', allowedCidrs: [] })).status).toBe(200);
  });

  it('keeps what another admin changed while a form that only demotes is saved', async () => {
    const form = { name: 'User', email: 'access-renamed@example.test', role: 'editor', allowedCidrs: ['192.0.2.0/24'], disabled: false };
    expect((await admin(`/admins/${userId}`, 'PUT', form)).status).toBe(200);
    const saveDuring = async (change: string, input: object) => {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(`UPDATE admins SET ${change} WHERE id = $1`, [userId]);
        const saved = admin(`/admins/${userId}`, 'PUT', input);
        // The form was read against the old row, and now waits for the new one.
        await vi.waitFor(async () => expect((await query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows).toHaveLength(1), { timeout: 5_000 });
        await other.query('COMMIT');
        expect((await saved).status).toBe(200);
      } finally {
        other.release();
      }
    };
    await saveDuring("disabled = true, email = 'access-fixed@example.test', allowed_cidrs = '192.0.2.7'", { ...form, role: 'viewer' });
    expect(await getAdminById(userId)).toMatchObject({
      role: 'viewer', disabled: true, email: 'access-fixed@example.test', allowedCidrs: ['192.0.2.7'],
    });
    // A request for a disabled account keeps it disabled, whoever enables it meanwhile.
    expect((await admin(`/admins/${userId}`, 'PUT', { role: 'editor' })).status).toBe(200);
    await saveDuring('disabled = false', { role: 'viewer', disabled: true });
    expect(await getAdminById(userId)).toMatchObject({ role: 'viewer', disabled: true });
    expect((await admin(`/admins/${userId}`, 'PUT', { ...form, role: 'viewer', allowedCidrs: [] })).status).toBe(200);
  });

  it('changes the own profile and password', async () => {
    const rename = () => admin('/profile', 'PUT', { name: 'Renamed', email: 'access-first@example.test' });
    expect((await withoutAudit('admin.update', rename)).status).toBe(500);
    expect((await admin('/test/session', 'GET')).body.name).toBe('First');
    await needsAudit('admin.update', 200, 'Failed to update profile', rename);

    await addSession('access-admin-session', adminId);
    const { entry } = await needsAudit('admin.update', 200, 'Failed to change password', () => admin('/profile/password', 'PUT', {
      currentPassword: PASSWORD, newPassword: 'Another-Password-1234',
    }));
    expect(entry).toMatchObject({ admin_id: adminId, new_values: { passwordChanged: true } });
    expect(await hasSession('access-admin-session')).toBe(false);
  });

  it('completes a password recovery, whose link works until then', async () => {
    const token = 'access-audit-link';
    await query(`INSERT INTO admin_password_recovery_tokens (admin_id, token_hash, expires_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP + interval '5 minutes')`, [userId, hashEmailToken(token)]);
    const { entry } = await needsAudit('admin.password_recovery_completed', 200, 'Password reset failed',
      () => send('/auth/recovery/reset', 'POST', { token, password: 'Recovered-Password-1234' }));
    expect(entry).toMatchObject({ entity_id: String(userId), new_values: { email: 'access-renamed@example.test' } });
  });

  it('creates an API key, and revokes and deletes one even when that cannot be audited', async () => {
    const { reply, entry } = await needsAudit('api_key.create', 201, 'Failed to create API key', () => admin('/api-keys', 'POST', {
      name: 'Automation', role: 'viewer', scopes: ['metrics:read'],
    }));
    const { id, plainText } = reply.body.data;
    expect(entry).toMatchObject({ admin_id: adminId, entity_id: String(id), new_values: { name: 'Automation' } });
    expect(JSON.stringify(entry)).not.toContain(plainText);

    expect((await withoutAudit('api_key.revoke', () => admin(`/api-keys/${id}/revoke`, 'POST'))).status).toBe(200);
    expect((await query('SELECT 1 FROM admin_api_keys WHERE id = $1 AND revoked_at IS NOT NULL', [id])).rows).toHaveLength(1);
    expect((await entries('api_key.revoke')).filter(revoked => revoked.entity_id === String(id))).toHaveLength(0);
    expect((await withoutAudit('api_key.delete', () => admin(`/api-keys/${id}`, 'DELETE'))).status).toBe(200);
    expect((await query('SELECT 1 FROM admin_api_keys WHERE id = $1', [id])).rows).toHaveLength(0);
  });

  it('provisions an API key at startup only with its entry', async () => {
    const provision = (scopes: string[]) => provisionApiKey({ name: 'Provisioned', token: 'access-audit-provisioned-token', role: 'viewer', scopes });
    for (const [action, scopes, outcome] of [
      ['api_key.create', ['dkim:read-key'], 'created'], ['api_key.update', ['metrics:read'], 'updated'],
    ] as const) {
      const before = { access: await access(), entries: (await entries(action)).length };
      await expect(withoutAudit(action, () => provision([...scopes]))).rejects.toThrow('audit log is not writable');
      expect(await access()).toEqual(before.access);
      expect(await provision([...scopes])).toBe(outcome);
      expect(await provision([...scopes])).toBe('unchanged');
      const written = await entries(action);
      expect(written).toHaveLength(before.entries + 1);
      expect(written.at(-1)).toMatchObject({ admin_id: null, new_values: { name: 'Provisioned', scopes, provisioned: true } });
    }
  });

  it('adds and changes a known address, and removes one even when nothing can be audited', async () => {
    const message = 'audit log is not writable';
    const added = await needsAudit('known_address.create', 200, message,
      () => admin('/security/known-addresses', 'POST', { network: '203.0.113.70', label: 'Office' }));
    const { id } = added.reply.body.data;
    expect(added.entry).toMatchObject({ admin_id: adminId, entity_id: id, new_values: { network: '203.0.113.70/32', label: 'Office' } });
    const changed = await needsAudit('known_address.update', 200, message,
      () => admin(`/security/known-addresses/${id}`, 'PATCH', { network: '203.0.113.0/24', label: 'Office' }));
    expect(changed.entry).toMatchObject({ old_values: { network: '203.0.113.70/32' }, new_values: { network: '203.0.113.0/24' } });
    expect((await admin(`/security/known-addresses/${id}`, 'DELETE')).status).toBe(200);
  });

  it('gives SSH access, all networks of a request or none, and takes it back even when that cannot be audited', async () => {
    const message = 'audit log is not writable';
    await needsAudit('ssh_access.grant', 201, message, () => admin('/ssh-access/grants', 'POST', { adminId: userId, reason: 'On call' }));
    user = await signedIn(userId);
    const own = await needsAudit('ssh_access.grant', 201, message, () => user('/profile/ssh-access/own-addresses', 'POST', {}));
    expect(own.entry).toMatchObject({ admin_id: userId, new_values: { network: '198.51.100.7/32', ownerAdminId: userId } });
    // Longer access to the same address is more access too.
    await needsAudit('ssh_access.grant', 201, message, () => user('/profile/ssh-access/own-addresses', 'POST', { minutes: 120 }));

    const before = { access: await access(), entries: (await entries('ssh_access.grant')).length };
    const networks = () => admin('/ssh-access/grants', 'POST', {
      networks: ['192.0.2.1', '192.0.2.2'], expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect((await withoutAudit('ssh_access.grant', networks)).status).toBe(500);
    expect(await access()).toEqual(before.access);
    const granted = await networks();
    expect(granted.body.data).toHaveLength(2);
    expect(await entries('ssh_access.grant')).toHaveLength(before.entries + 2);

    const [{ id }] = granted.body.data;
    expect((await withoutAudit('ssh_access.revoke', () => admin(`/ssh-access/grants/${id}`, 'DELETE'))).status).toBe(200);
    expect((await query('SELECT 1 FROM ssh_access_grants WHERE id = $1', [id])).rows).toHaveLength(0);
  });

  it('enrolls a Beacon device and leases its address, and revokes it even when that cannot be audited', async () => {
    const message = 'audit log is not writable';
    const verifier = randomBytes(32).toString('base64url');
    const redirectUri = 'http://127.0.0.1:49152/callback';
    const authorize = (name: string, approvalId?: string) => user('/beacon/authorize', 'POST', {
      name, platform: 'linux', arch: 'amd64', appVersion: '1.0.0', redirectUri, approvalId,
      state: randomBytes(32).toString('base64url'), codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const enroll = async (authorized: Reply) => {
      const code = new URL(authorized.body.data.redirectTo).searchParams.get('code');
      const { reply, entry } = await needsAudit('beacon.enroll', 200, message, () => send('/beacon/token', 'POST', { code, verifier, redirectUri }));
      expect(entry).toMatchObject({ admin_id: userId, entity_id: reply.body.data.deviceId });
      return reply.body.data as { token: string; deviceId: string };
    };

    await updateConfig({ beaconLoginApproval: 'always' });
    const { entry } = await needsAudit('approval.bypass', 200, 'Failed to allow sign-in without approval',
      () => admin(`/admins/${userId}/approval-bypass`, 'POST'));
    expect(entry).toMatchObject({ admin_id: adminId, entity_id: String(userId) });
    // The allowance is used up with the code, not by a failed attempt.
    const first = await enroll((await needsAudit('beacon.authorize', 200, message, () => authorize('First'))).reply);
    expect((await query('SELECT approval_bypass_until FROM admins WHERE id = $1', [userId])).rows[0].approval_bypass_until).toBeNull();

    const as = { Authorization: `Bearer ${first.token}` };
    const beat = (ip: string) => send('/beacon/heartbeat', 'POST', { capabilities: ['approvals'] }, { ...as, 'X-Forwarded-For': ip });
    const moved = await needsAudit('beacon.address_change', 200, message, () => beat('198.51.100.20'));
    expect(moved.entry).toMatchObject({ admin_id: userId, entity_id: first.deviceId, new_values: { network: '198.51.100.20/32' } });
    // Renewing the same address needs no entry.
    expect((await withoutAudit('beacon.address_change', () => beat('198.51.100.20'))).status).toBe(200);

    // An app's request from the user's own address is approved at once, only with its entry; one that waits needs none.
    const key = (await admin('/api-keys', 'POST', {
      name: 'App', role: 'viewer', scopes: ['approvals:request'], approvalSkipKnownAddress: true,
    })).body.data;
    const ask = (ip: string) => send('/api/approvals', 'POST', { user: 'access-renamed@example.test', ip }, { Authorization: `Bearer ${key.plainText}` });
    const requests = (await entries('approval.request')).length;
    const known = await needsAudit('approval.request', 201, message, () => ask('198.51.100.20'));
    expect(known.reply.body.data.status).toBe('approved');
    expect(known.entry).toMatchObject({
      admin_id: adminId, entity_id: known.reply.body.data.id, new_values: { adminId: userId, ip: '198.51.100.20', status: 'approved' },
    });
    const waiting = await withoutAudit('approval.request', () => ask('192.0.2.50'));
    expect(waiting).toMatchObject({ status: 201, body: { data: { status: 'pending' } } });
    expect((await query('SELECT status FROM approval_requests WHERE id = $1', [waiting.body.data.id])).rows).toEqual([{ status: 'pending' }]);
    expect(await entries('approval.request')).toHaveLength(requests + 1);
    expect((await ask('192.0.2.51')).status).toBe(201);
    expect((await entries('approval.request')).at(-1)).toMatchObject({ new_values: { status: 'pending' } });

    const pending = (await authorize('Second')).body.data.approval;
    const approved = await needsAudit('approval.decide', 200, message,
      () => send(`/beacon/approvals/${pending.id}`, 'POST', { decision: 'approve', number: pending.number }, as));
    expect(approved.entry).toMatchObject({ admin_id: userId, new_values: { status: 'approved', deviceId: first.deviceId } });
    const second = await needsAudit('beacon.authorize', 200, message, () => authorize('Second', pending.id));
    expect((await authorize('Second', pending.id)).status).toBe(403);
    await enroll(second.reply);

    // A refusal stands without its entry, a wrong number and a report included.
    for (const [decision, status] of [[{ decision: 'deny' }, 'denied'], [{ decision: 'report' }, 'reported']] as const) {
      const { id } = (await authorize('Third')).body.data.approval;
      const answer = await withoutAudit('approval.decide', () => send(`/beacon/approvals/${id}`, 'POST', decision, as));
      expect(answer).toMatchObject({ status: 200, body: { data: { status } } });
      expect((await query('SELECT status FROM approval_requests WHERE id = $1', [id])).rows[0].status).toBe(status);
    }
    const wrong = (await authorize('Third')).body.data.approval;
    const answer = { decision: 'approve', number: wrong.number === 100_000 ? 100_001 : 100_000 };
    expect((await withoutAudit('approval.decide', () => send(`/beacon/approvals/${wrong.id}`, 'POST', answer, as))).body.data.status).toBe('denied');

    expect((await withoutAudit('beacon.revoke', () => user(`/profile/beacon-devices/${first.deviceId}`, 'DELETE'))).status).toBe(200);
    expect((await beat('198.51.100.20')).status).toBe(401);
  });

  it('deletes an admin even when that cannot be audited', async () => {
    expect((await withoutAudit('admin.delete', () => admin(`/admins/${userId}`, 'DELETE'))).status).toBe(200);
    expect(await getAdminById(userId)).toBeNull();
  });
});
