import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import session from 'express-session';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, query } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createAdmin, updateAdmin } from '../db/queries/admins.js';
import { createApiKey } from '../db/queries/security.js';
import { provisionFleetAgent, recordFleetAgentHeartbeat, updateFleetAgentLabels } from '../db/queries/fleet-agents.js';
import { attachApiKey, csrfProtection, getCsrfToken } from '../middleware/security.js';
import { parseSshGateState, sshAccessEntries, sshAccessManifest } from '../services/ssh-access.js';
import { sshAccessProfileRoutes, sshAccessRoutes } from './ssh-access.js';

describe.skipIf(process.env.SSH_ACCESS_IT_DB !== '1')('SSH access grants with disposable PostgreSQL', () => {
  let base: string;
  let listener: Server;
  let operator: Awaited<ReturnType<typeof createAdmin>>;
  let granted: Awaited<ReturnType<typeof createAdmin>>;
  let leaver: Awaited<ReturnType<typeof createAdmin>>;
  let manageKey: string;
  let viewerKey: string;
  const staging = 'ssh-access-staging';
  const production = 'ssh-access-production';
  const gate = { enabled: true, mode: 'enforcing', ports: [22], breakGlass: ['192.0.2.0/24'], entries: 0 };

  async function lease(adminId: number, network: string, validFrom = new Date(Date.now() - 3_600_000)) {
    const { rows } = await query<{ id: string }>(`
      INSERT INTO beacon_devices (admin_id, admin_uid, name, platform, arch, app_version, token_hash)
      SELECT id, uid, 'Laptop', 'linux', 'amd64', '1.0.0', $2 FROM admins WHERE id = $1 RETURNING id::text`,
    [adminId, randomBytes(32).toString('hex')]);
    await query(`
      INSERT INTO host_security_known_addresses (network, label, source, beacon_device_id, family, valid_from, expires_at)
      VALUES ($1::cidr, 'Beacon', 'beacon', $2, family($1::inet), $3, CURRENT_TIMESTAMP + interval '2 hours')`,
    [network, rows[0].id, validFrom]);
  }

  beforeAll(async () => {
    if (process.env.DB_NAME !== 'robin_test_ssh_access' || process.env.DB_HOST !== '127.0.0.1') {
      throw new Error('Use the disposable loopback robin_test_ssh_access database');
    }
    await initializeSchema();
    await initializeSchema();
    operator = await createAdmin('Operator', 'ssh-operator@example.test', 'fixture', 'admin');
    granted = await createAdmin('Granted', 'ssh-granted@example.test', 'fixture', 'viewer');
    leaver = await createAdmin('Leaver', 'ssh-leaver@example.test', 'fixture', 'viewer');
    await query(`INSERT INTO admin_config (key, value) VALUES ('beaconExpireOnUserDisable', 'false')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    for (const agentId of [staging, production]) {
      await provisionFleetAgent({ agentId, name: agentId, credential: `${agentId}-credential` });
    }
    await updateFleetAgentLabels(staging, { env: 'staging', role: 'mail' });
    await updateFleetAgentLabels(production, { env: 'production', role: 'mail' });
    await lease(granted.id, '203.0.113.10/32');
    await lease(leaver.id, '203.0.113.20/32');
    const key = (name: string, role: 'admin' | 'viewer') => createApiKey({
      name, role, scopes: ['security:read', 'security:manage'], allowedCidrs: [], createdBy: operator.id, expiresAt: null,
    });
    manageKey = (await key('ssh-manage', 'admin')).plainText;
    viewerKey = (await key('ssh-viewer', 'viewer')).plainText;

    const app = express();
    app.use(express.json(), session({ secret: 'ssh-access-integration-only-secret', resave: false, saveUninitialized: false }));
    app.post('/test/session/:id', (req, res) => {
      const user = [operator, granted, leaver].find(item => String(item.id) === req.params.id);
      if (!user) { res.sendStatus(404); return; }
      req.session.admin = { id: user.id, uid: user.uid, name: user.name, email: user.email, role: user.role };
      res.json({ csrfToken: getCsrfToken(req) });
    });
    app.use('/api', attachApiKey, csrfProtection);
    app.use('/api/profile/ssh-access', sshAccessProfileRoutes);
    app.use('/api/security/ssh-access', sshAccessRoutes);
    listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    if (listener) await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await closePool();
  });

  async function send(path: string, method: string, input?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() as { data?: any; error?: string } };
  }

  async function browser(id: number) {
    const response = await fetch(`${base}/test/session/${id}`, { method: 'POST' });
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    const { csrfToken } = await response.json() as { csrfToken: string };
    return { Cookie: cookie, 'X-CSRF-Token': csrfToken, 'X-Forwarded-For': '198.51.100.7' };
  }

  const manage = () => ({ Authorization: `Bearer ${manageKey}` });

  it('keeps grant management to administrators', async () => {
    expect((await send('/api/security/ssh-access/grants', 'GET', undefined, { Authorization: `Bearer ${viewerKey}` })).status).toBe(403);
    expect((await send('/api/security/ssh-access/grants', 'GET', undefined, await browser(granted.id))).status).toBe(403);
    expect((await send('/api/security/ssh-access/grants', 'GET', undefined, manage())).status).toBe(200);
  });

  it('admits a granted user\'s Beacon address only on hosts matching the grant labels', async () => {
    const created = await send('/api/security/ssh-access/grants', 'POST',
      { adminId: granted.id, hostLabels: { env: 'staging' }, reason: 'On call' }, manage());
    expect(created.status).toBe(201);
    expect(created.body.data[0]).toMatchObject({ adminId: granted.id, hostLabels: { env: 'staging' }, createdBy: 'Operator' });
    expect((await sshAccessEntries(staging)).map(entry => [entry.kind, entry.network, entry.adminName]))
      .toEqual([['beacon', '203.0.113.10/32', 'Granted']]);
    expect(await sshAccessEntries(production)).toEqual([]);
  });

  it('drops a disabled user even when their leases survive', async () => {
    await send('/api/security/ssh-access/grants', 'POST', { adminId: leaver.id, hostLabels: { env: 'staging' } }, manage());
    expect((await sshAccessEntries(staging)).map(entry => entry.network)).toContain('203.0.113.20/32');
    await updateAdmin(leaver.id, { disabled: true });
    const lease = await query("SELECT 1 FROM host_security_known_addresses WHERE network = '203.0.113.20/32' AND is_current");
    expect(lease.rowCount).toBe(1);
    expect((await sshAccessEntries(staging)).map(entry => entry.network)).not.toContain('203.0.113.20/32');
  });

  it('requires an expiry within a week for network grants and scopes them to one host', async () => {
    expect((await send('/api/security/ssh-access/grants', 'POST', { networks: ['198.51.100.0/24'] }, manage())).status).toBe(400);
    const tooLong = new Date(Date.now() + 8 * 86_400_000).toISOString();
    expect((await send('/api/security/ssh-access/grants', 'POST', { networks: ['198.51.100.0/24'], expiresAt: tooLong }, manage())).status).toBe(400);
    const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const hostBits = await send('/api/security/ssh-access/grants', 'POST', { networks: ['198.51.100.7/24'], expiresAt }, manage());
    expect(hostBits).toMatchObject({ status: 400, body: { error: '198.51.100.7/24 has host bits set; use 198.51.100.0/24' } });
    const open = await send('/api/security/ssh-access/grants', 'POST',
      { networks: ['0.0.0.0/0', '::/0'], agentId: production, expiresAt, reason: 'Maintenance' }, manage());
    expect(open.status).toBe(201);
    expect(open.body.data).toHaveLength(2);
    expect((await sshAccessEntries(production)).map(entry => entry.network).sort()).toEqual(['0.0.0.0/0', '::/0']);
    expect((await sshAccessEntries(staging)).map(entry => entry.network)).not.toContain('0.0.0.0/0');
    for (const grant of open.body.data) {
      expect((await send(`/api/security/ssh-access/grants/${grant.id}`, 'DELETE', undefined, manage())).status).toBe(200);
    }
    expect(await sshAccessEntries(production)).toEqual([]);
  });

  it('lets a granted user admit their own address only where their grants apply', async () => {
    const operatorBrowser = await browser(operator.id);
    expect((await send('/api/profile/ssh-access/own-addresses', 'POST', {}, operatorBrowser)).status).toBe(403);
    const headers = await browser(granted.id);
    const admitted = await send('/api/profile/ssh-access/own-addresses', 'POST', { minutes: 30 }, headers);
    expect(admitted.status).toBe(201);
    expect(admitted.body.data).toMatchObject({ network: '198.51.100.7/32', ownerAdminId: granted.id });
    const again = await send('/api/profile/ssh-access/own-addresses', 'POST', { minutes: 60 }, headers);
    expect(again.body.data.id).toBe(admitted.body.data.id);
    expect((await sshAccessEntries(staging)).find(entry => entry.kind === 'self')?.network).toBe('198.51.100.7/32');
    expect((await sshAccessEntries(production)).some(entry => entry.kind === 'self')).toBe(false);
    const mine = await send('/api/profile/ssh-access', 'GET', undefined, headers);
    expect(mine.body.data.ownAddresses).toHaveLength(1);
    expect(mine.body.data.currentAddress).toBe('198.51.100.7');
    expect((await send(`/api/profile/ssh-access/own-addresses/${admitted.body.data.id}`, 'DELETE', undefined, operatorBrowser)).status).toBe(404);
    expect((await send(`/api/profile/ssh-access/own-addresses/${admitted.body.data.id}`, 'DELETE', undefined, headers)).status).toBe(200);
  });

  it('sends the list only to a gate-enabled agent, rounded and stable', async () => {
    expect((await sshAccessManifest(staging)).entries).toEqual([]);
    await recordFleetAgentHeartbeat(staging, { sshGate: parseSshGateState(gate) });
    const first = await sshAccessManifest(staging);
    expect(first.entries.map(entry => entry.network)).toEqual(['203.0.113.10/32']);
    expect(Date.parse(first.entries[0].expiresAt) % (15 * 60_000)).toBe(0);
    expect((await sshAccessManifest(staging)).etag).toBe(first.etag);
  });

  it('lists recent logins the gate would refuse', async () => {
    const event = (ip: string, minutesAgo: number) => query(`
      INSERT INTO host_security_events (agent_id, event_id, observed_at, event)
      VALUES ($1, $2, CURRENT_TIMESTAMP - make_interval(mins => $3), $4::jsonb)`,
    [staging, randomBytes(8).toString('hex'), minutesAgo, JSON.stringify({ type: 'login', sourceIp: ip, user: 'deploy', process: 'sshd', line: '' })]);
    await event('203.0.113.10', 10);
    await event('192.0.2.44', 10);
    await event('127.0.0.1', 10);
    await event('198.51.100.99', 10);
    await event('198.51.100.99', 5);
    const host = await send(`/api/security/ssh-access/hosts/${staging}`, 'GET', undefined, manage());
    expect(host.status).toBe(200);
    expect(host.body.data.gate).toMatchObject({ enabled: true, mode: 'enforcing', breakGlass: ['192.0.2.0/24'] });
    expect(host.body.data.refusedLogins).toEqual([
      expect.objectContaining({ sourceIp: '198.51.100.99', logins: 2, users: ['deploy'] }),
    ]);
  });
});
