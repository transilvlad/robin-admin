import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import session from 'express-session';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, query } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createAdmin, deleteAdmin, updateAdmin } from '../db/queries/admins.js';
import { getConfig, updateConfig } from '../db/queries/config.js';
import { provisionFleetAgent } from '../db/queries/fleet-agents.js';
import { MAX_BEACON_DEVICES } from '../db/queries/beacon.js';
import { createAlertDelivery, createAlertWebhook } from '../db/queries/alerts.js';
import { attachApiKey, csrfProtection, enforceIpRestrictions, getCsrfToken } from '../middleware/security.js';
import { beaconRoutes, beaconProfileRoutes, beaconAdminRoutes } from './beacon.js';
import { hostSecurityAgentRoutes, hostSecurityRoutes } from './host-security.js';

describe.skipIf(process.env.BEACON_IT_DB !== '1')('Robin Beacon with disposable PostgreSQL', () => {
  let base: string;
  let listener: Server;
  let owner: Awaited<ReturnType<typeof createAdmin>>;
  let other: Awaited<ReturnType<typeof createAdmin>>;
  let operator: Awaited<ReturnType<typeof createAdmin>>;
  const callback = 'http://127.0.0.1:49152/callback';
  const agentId = 'beacon-test-agent';
  const agentToken = 'beacon-test-agent-credential';
  let nextSource = 10;

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'robin_test_beacon' || process.env.DB_HOST !== '127.0.0.1') {
      throw new Error('Use the disposable loopback robin_test_beacon database');
    }
    await query(`CREATE TABLE IF NOT EXISTS host_security_known_addresses (
      id BIGSERIAL PRIMARY KEY, network CIDR NOT NULL UNIQUE, label VARCHAR(128) NOT NULL, expires_at TIMESTAMPTZ
    )`);
    await query(`INSERT INTO host_security_known_addresses (network, label) VALUES ('203.0.113.8/32', 'Legacy office')`);
    await initializeSchema();
    await initializeSchema();
    owner = await createAdmin('Owner', 'beacon-owner@example.test', 'fixture', 'viewer');
    other = await createAdmin('Other', 'beacon-other@example.test', 'fixture', 'viewer');
    operator = await createAdmin('Operator', 'beacon-admin@example.test', 'fixture', 'admin');
    await provisionFleetAgent({ agentId, name: 'Beacon test host', credential: agentToken });
    const app = express();
    app.use(express.json(), session({ secret: 'beacon-integration-only-secret', resave: false, saveUninitialized: false }));
    app.post('/test/session/:id', async (req, res) => {
      const user = [owner, other, operator].find(item => String(item.id) === req.params.id);
      if (!user) { res.sendStatus(404); return; }
      req.session.admin = { id: user.id, uid: user.uid, name: user.name, email: user.email, role: user.role };
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api', attachApiKey, enforceIpRestrictions, csrfProtection);
    app.use('/api/beacon', beaconRoutes);
    app.use('/api/profile/beacon-devices', beaconProfileRoutes);
    app.use('/api/security/beacon-devices', beaconAdminRoutes);
    app.use('/api/security', hostSecurityRoutes);
    app.use('/api/fleet/agent/host-security', hostSecurityAgentRoutes);
    listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  }, 60000);

  afterAll(async () => {
    if (listener) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await closePool();
  });

  async function login(id: number) {
    const response = await fetch(`${base}/test/session/${id}`, { method: 'POST' });
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    const { csrfToken } = await response.json() as { csrfToken: string };
    return { cookie, csrfToken };
  }

  async function send(path: string, method: string, input: unknown, headers: Record<string, string> = {}) {
    const source = `198.51.100.${nextSource++ % 240 + 1}`;
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': source, ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  }

  async function authorize(userId: number, name: string) {
    const browser = await login(userId);
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const request = {
      name, platform: 'linux', arch: 'amd64', appVersion: '1.0.0', redirectUri: callback,
      state, codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    };
    const approved = await send('/api/beacon/authorize', 'POST', request,
      { Cookie: browser.cookie, 'X-CSRF-Token': browser.csrfToken });
    expect(approved.status).toBe(200);
    const returned = new URL(approved.body.data.redirectTo);
    expect(returned.searchParams.get('state')).toBe(state);
    const code = returned.searchParams.get('code');
    return { tokenBody: { code, verifier, redirectUri: callback }, browser };
  }

  async function enroll(userId: number, name: string) {
    const { tokenBody, browser } = await authorize(userId, name);
    const issued = await send('/api/beacon/token', 'POST', tokenBody);
    expect(issued.status).toBe(200);
    return { ...issued.body.data as { token: string; deviceId: string }, tokenBody, browser };
  }

  it('migrates manual entries and enrolls a viewer without granting address-management rights', async () => {
    const old = await query<{ source: string }>("SELECT source FROM host_security_known_addresses WHERE label = 'Legacy office'");
    expect(old.rows[0].source).toBe('manual');
    const first = await enroll(owner.id, 'Owner laptop');
    expect((await send('/api/beacon/token', 'POST', first.tokenBody)).status).toBe(400);
    expect((await send('/api/security/known-addresses', 'POST',
      { network: '198.51.100.50', label: 'No' }, { Authorization: `Bearer ${first.token}` })).status).toBe(401);
    const badCsrf = await send('/api/beacon/authorize', 'POST', {}, { Cookie: first.browser.cookie });
    expect(badCsrf.status).toBe(403);
    const wrongOwner = await login(other.id);
    expect((await send('/api/security/beacon-devices', 'GET', undefined, { Cookie: first.browser.cookie })).status).toBe(403);
    const adminBrowser = await login(operator.id);
    expect((await send('/api/security/beacon-devices', 'GET', undefined, { Cookie: adminBrowser.cookie })).status).toBe(200);
    expect((await send(`/api/profile/beacon-devices/${first.deviceId}`, 'DELETE', undefined,
      { Cookie: wrongOwner.cookie, 'X-CSRF-Token': wrongOwner.csrfToken })).status).toBe(404);
  });

  it('returns the configured release source and advertised version to signed-in users', async () => {
    const browser = await login(owner.id);
    const previousSettings = await getConfig();
    const previousRelease = process.env.ROBIN_ADMIN_RELEASE;
    process.env.ROBIN_ADMIN_RELEASE = 'v1.2.3';
    await updateConfig({ beaconUpdateBaseUrl: 'https://mirror.example.test/robin/releases' });
    try {
      const result = await send('/api/profile/beacon-devices/download-info', 'GET', undefined, { Cookie: browser.cookie });
      expect(result.status).toBe(200);
      expect(result.body.data).toEqual({
        releaseBaseUrl: 'https://mirror.example.test/robin/releases',
        serverVersion: 'v1.2.3',
      });
      expect((await send('/api/profile/beacon-devices/download-info', 'GET', undefined)).status).toBe(401);
    } finally {
      await updateConfig({ beaconUpdateBaseUrl: previousSettings.beaconUpdateBaseUrl });
      if (previousRelease === undefined) delete process.env.ROBIN_ADMIN_RELEASE;
      else process.env.ROBIN_ADMIN_RELEASE = previousRelease;
    }
  });

  it('rejects wrong PKCE, redirects, expired codes, and replay', async () => {
    const { tokenBody } = await authorize(owner.id, 'PKCE test');
    expect((await send('/api/beacon/token', 'POST', { ...tokenBody, verifier: 'x'.repeat(43) })).status).toBe(400);
    expect((await send('/api/beacon/token', 'POST', { ...tokenBody, redirectUri: 'http://127.0.0.1:49153/callback' })).status).toBe(400);
    expect((await send('/api/beacon/token', 'POST', tokenBody)).status).toBe(200);
    expect((await send('/api/beacon/token', 'POST', tokenBody)).status).toBe(400);
    const expired = await authorize(owner.id, 'Expired code');
    await query("UPDATE beacon_authorizations SET expires_at = CURRENT_TIMESTAMP - interval '1 second' WHERE code_hash = $1",
      [createHash('sha256').update(expired.tokenBody.code!).digest('hex')]);
    expect((await send('/api/beacon/token', 'POST', expired.tokenBody)).status).toBe(400);
  });

  it('enforces account CIDRs and stops updates when disabled while allowing revocation', async () => {
    const device = await enroll(owner.id, 'Policy test');
    try {
      await updateAdmin(owner.id, { allowedCidrs: ['192.0.2.0/24'] });
      expect((await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${device.token}` })).status).toBe(403);
      expect((await send('/api/beacon/heartbeat', 'POST', { appVersion: 'v1.1.0' }, {
        Authorization: `Bearer ${device.token}`, 'X-Forwarded-For': '192.0.2.10',
      })).status).toBe(200);
      const status = await send('/api/beacon/status', 'GET', undefined, {
        Authorization: `Bearer ${device.token}`, 'X-Forwarded-For': '192.0.2.10',
      });
      expect(status.body.data.appVersion).toBe('v1.1.0');
      expect((await send('/api/beacon/heartbeat', 'POST', { appVersion: 'bad version' }, {
        Authorization: `Bearer ${device.token}`, 'X-Forwarded-For': '192.0.2.10',
      })).status).toBe(400);
      await updateAdmin(owner.id, { allowedCidrs: [] });
      await updateConfig({ beaconEnabled: false });
      expect((await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${device.token}` })).status).toBe(403);
      expect((await send('/api/beacon/session', 'DELETE', undefined, { Authorization: `Bearer ${device.token}` })).status).toBe(200);
    } finally {
      await updateAdmin(owner.id, { allowedCidrs: [] });
      await updateConfig({ beaconEnabled: true });
    }
  });

  it('keeps one current lease after concurrent changes and starts a new interval after expiry', async () => {
    const device = await enroll(owner.id, 'Concurrent test');
    const beat = (ip: string) => send('/api/beacon/heartbeat', 'POST', {}, {
      Authorization: `Bearer ${device.token}`, 'X-Forwarded-For': ip,
    });
    const results = await Promise.all([beat('198.51.100.31'), beat('198.51.100.32')]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const current = await query<{ id: string; network: string }>(
      'SELECT id::text, network::text FROM host_security_known_addresses WHERE beacon_device_id = $1 AND is_current',
      [device.deviceId],
    );
    expect(current.rows).toHaveLength(1);
    await query("UPDATE host_security_known_addresses SET expires_at = CURRENT_TIMESTAMP - interval '1 second' WHERE id = $1", [current.rows[0].id]);
    expect((await beat(current.rows[0].network.split('/')[0])).status).toBe(200);
    const history = await query<{ is_current: boolean }>(
      'SELECT is_current FROM host_security_known_addresses WHERE beacon_device_id = $1 ORDER BY id', [device.deviceId],
    );
    expect(history.rows.filter(row => row.is_current)).toHaveLength(1);
    expect(history.rows.length).toBeGreaterThanOrEqual(3);
    const manual = await send('/api/security/known-addresses?source=manual', 'GET', undefined, { Cookie: device.browser.cookie });
    expect(manual.body.data.items.every((item: { source: string }) => item.source === 'manual')).toBe(true);
    expect((await send('/api/security/known-addresses?source=unknown', 'GET', undefined, { Cookie: device.browser.cookie })).status).toBe(400);
  });

  it('renews each device independently, preserves history, and classifies delayed sign-ins at event time', async () => {
    const first = await enroll(owner.id, 'Laptop one');
    const second = await enroll(other.id, 'Laptop two');
    const beat = (token: string, ip: string) => send('/api/beacon/heartbeat', 'POST', {}, {
      Authorization: `Bearer ${token}`, 'X-Forwarded-For': ip,
    });
    const before = new Date(Date.now() - 10_000).toISOString();
    expect((await beat(first.token, '198.51.100.20')).status).toBe(200);
    expect((await beat(second.token, '198.51.100.20')).status).toBe(200);
    const firstRow = await query<{ id: string; valid_from: Date }>(
      'SELECT id::text, valid_from FROM host_security_known_addresses WHERE beacon_device_id = $1 AND is_current', [first.deviceId],
    );
    expect((await beat(first.token, '198.51.100.21')).status).toBe(200);
    const rows = await query<{ is_current: boolean; expires_at: Date }>(
      "SELECT is_current, expires_at FROM host_security_known_addresses WHERE network = '198.51.100.20/32' ORDER BY id",
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map(row => row.is_current)).toEqual([false, true]);
    const eventTime = new Date(firstRow.rows[0].valid_from.getTime() + 1).toISOString();
    const event = (id: string, observedAt: string) => ({
      id: id.repeat(64), observedAt, type: 'login', sourceIp: '198.51.100.20',
      user: 'fixture', process: 'sshd', authMethod: 'publickey', line: 'fixture',
    });
    const events = await send('/api/fleet/agent/host-security/events', 'POST', {
      version: 1, batchId: 'f'.repeat(64), events: [event('1', before), event('2', eventTime)], counters: [],
    }, { Authorization: `Bearer ${agentToken}`, 'X-Robin-Agent-Id': agentId });
    expect(events.status).toBe(200);
    const stored = await query<{ event_id: string; known_address_id: string | null }>(
      'SELECT event_id, known_address_id::text FROM host_security_events WHERE agent_id = $1 ORDER BY event_id', [agentId],
    );
    expect(stored.rows[0].known_address_id).toBeNull();
    expect(stored.rows[1].known_address_id).toBe(firstRow.rows[0].id);
    expect((await send('/api/beacon/session', 'DELETE', undefined, { Authorization: `Bearer ${first.token}` })).status).toBe(200);
    expect((await beat(first.token, '198.51.100.21')).status).toBe(401);
    expect((await beat(second.token, '198.51.100.20')).status).toBe(200);
  });

  it('feeds accepted Robin Beacon alerts to admin devices without skipping late deliveries', async () => {
    process.env.ROBIN_ADMIN_ENCRYPTION_KEY ??= 'beacon-integration-only-encryption-key';
    const viewer = await enroll(owner.id, 'Viewer alerts');
    const admin = await enroll(operator.id, 'Admin alerts');
    const as = (token: string) => ({ Authorization: `Bearer ${token}` });
    const events = (token: string, after?: number | string, wait = 0) => send(
      `/api/beacon/events?wait=${wait}${after === undefined ? '' : `&alertsAfter=${after}`}`, 'GET', undefined, as(token));
    const feed = async (after?: number | string) => {
      const res = await events(admin.token, after);
      return { status: res.status, body: { data: res.body.data?.alerts && { ...res.body.data.alerts, alerts: res.body.data.alerts.items } } };
    };
    expect((await send('/api/beacon/heartbeat', 'POST', {}, as(viewer.token))).body.data.alertsAvailable).toBe(false);
    expect((await send('/api/beacon/heartbeat', 'POST', {}, as(admin.token))).body.data.alertsAvailable).toBe(true);
    expect((await events(viewer.token)).body.data).toEqual({ alerts: null });
    expect((await feed('-1')).status).toBe(400);
    expect((await events(admin.token, undefined, 'x')).status).toBe(400);

    const webhook = await createAlertWebhook({ name: 'Robin Beacon', adapter: 'beacon', webhookUrl: 'robin-beacon', enabled: true });
    const deliver = async (eventKind: 'failure' | 'repeat' | 'recovery', summary: string, status = 'accepted') => {
      const delivery = await createAlertDelivery({
        dedupeKey: `beacon-feed:${randomBytes(8).toString('hex')}`, webhookId: webhook.id, webhookName: webhook.name,
        fleetServiceId: null, serviceId: 'mail', serviceName: 'Mail', serviceType: 'robin',
        alertType: 'availability', eventKind, adapter: 'beacon', payload: { summary },
      });
      await query('UPDATE alert_deliveries SET status = $2 WHERE id = $1', [delivery.id, status]);
      return delivery;
    };
    await deliver('failure', 'Before sign-in');
    const initial = await feed();
    expect(initial.body.data).toMatchObject({ total: 0, alerts: [] });

    await deliver('failure', 'Mail relay down');
    const late = await deliver('recovery', 'Mail relay recovered', 'pending');
    await deliver('recovery', 'Queue recovered');
    await deliver('repeat', 'Still down');
    const first = await feed(initial.body.data.cursor);
    expect(first.body.data).toMatchObject({
      cursor: late.id - 1, total: 1,
      alerts: [{ eventKind: 'failure', title: 'Robin Admin alert', body: 'Mail relay down' }],
    });

    await query("UPDATE alert_deliveries SET status = 'accepted' WHERE id = $1", [late.id]);
    const second = await feed(first.body.data.cursor);
    expect(second.body.data.total).toBe(2);
    expect(second.body.data.alerts.map((alert: { title: string; body: string }) => `${alert.title}: ${alert.body}`)).toEqual([
      'Robin Admin recovery: Mail relay recovered',
      'Robin Admin recovery: Queue recovered',
    ]);
    expect((await feed(999999999999)).body.data).toMatchObject({ cursor: second.body.data.cursor, total: 0 });

    // A waiting request returns as soon as an alert is accepted.
    const started = Date.now();
    const waiting = events(admin.token, second.body.data.cursor, 20);
    setTimeout(() => void deliver('failure', 'Disk full'), 300);
    const woken = await waiting;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(woken.body.data.alerts.items.map((alert: { body: string }) => alert.body)).toEqual(['Disk full']);

    // With nothing new, the request waits and returns an empty feed.
    const quiet = Date.now();
    const empty = await events(admin.token, woken.body.data.alerts.cursor, 3);
    expect(Date.now() - quiet).toBeGreaterThanOrEqual(2_500);
    expect(empty.body.data.alerts).toMatchObject({ cursor: woken.body.data.alerts.cursor, total: 0, items: [] });
  }, 30_000);

  it('limits how many active devices one user can enroll', async () => {
    const user = operator;
    await query(`INSERT INTO beacon_devices (admin_id, admin_uid, name, platform, arch, app_version, token_hash)
      SELECT $1, $2, 'Spare ' || n, 'linux', 'amd64', '1.0.0', encode(sha256(('spare-' || n)::bytea), 'hex')
      FROM generate_series(1, $3::int - (SELECT count(*)::int FROM beacon_devices WHERE admin_id = $1 AND revoked_at IS NULL)) n`,
    [user.id, user.uid, MAX_BEACON_DEVICES]);
    const { tokenBody } = await authorize(user.id, 'One too many');
    expect((await send('/api/beacon/token', 'POST', tokenBody)).status).toBe(409);
    await query("UPDATE beacon_devices SET revoked_at = CURRENT_TIMESTAMP WHERE admin_id = $1 AND name = 'Spare 1'", [user.id]);
    expect((await send('/api/beacon/token', 'POST', tokenBody)).status).toBe(200);
  });

  it('revokes devices on disable or deletion and honors the configured expiration policy', async () => {
    const first = await enroll(owner.id, 'Disable test');
    await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${first.token}` });
    await updateAdmin(owner.id, { disabled: true });
    const expired = await query<{ revoked: boolean; active: boolean }>(`
      SELECT d.revoked_at IS NOT NULL AS revoked, k.expires_at > CURRENT_TIMESTAMP AS active
      FROM beacon_devices d JOIN host_security_known_addresses k ON k.beacon_device_id = d.id WHERE d.id = $1`, [first.deviceId]);
    expect(expired.rows[0]).toEqual({ revoked: true, active: false });
    await updateAdmin(owner.id, { disabled: false });
    expect((await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${first.token}` })).status).toBe(401);

    await updateConfig({ beaconExpireOnUserDisable: false });
    const kept = await enroll(other.id, 'Delete test');
    await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${kept.token}` });
    await deleteAdmin(other.id);
    const remaining = await query<{ active: boolean; beacon_device_id: string | null }>(`
      SELECT expires_at > CURRENT_TIMESTAMP AS active, beacon_device_id::text
      FROM host_security_known_addresses WHERE label = 'Robin Beacon: Delete test'`);
    expect(remaining.rows[0]).toEqual({ active: true, beacon_device_id: null });
    expect((await send('/api/beacon/heartbeat', 'POST', {}, { Authorization: `Bearer ${kept.token}` })).status).toBe(401);
  });
});
