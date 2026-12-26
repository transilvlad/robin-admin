/**
 * Changes to access that meet in PostgreSQL, against a REAL Postgres. The audit
 * entry in a change locks the acting admin's row last, so without care each
 * pair here is a deadlock. Both changes must be made.
 * Skipped by default; run like the other *.integration.test.ts files.
 */
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, pool, query } from '../connection.js';
import { initializeSchema } from '../schema.js';
import { admitOwnAddress, createSshAccessGrants } from '../../services/ssh-access.js';
import { createAdmin, deleteAdmin, getAdminByEmail, getAdminById, updateAdmin } from './admins.js';
import { createApprovalRequest, decideApproval, endApprovalBypass, getApprovalStatus } from './approvals.js';
import { createAuditEntry } from './audit.js';
import { createBeaconAuthorization, registerBeaconAddress, type BeaconDevice } from './beacon.js';

describe.skipIf(process.env.ROLLUP_IT_DB !== '1')('changes to access made at the same time (integration)', () => {
  let actor: Awaited<ReturnType<typeof createAdmin>>;
  let device: BeaconDevice;

  beforeAll(async () => { await initializeSchema(); }, 60_000);
  beforeEach(async () => {
    await query('DELETE FROM admins');
    actor = await createAdmin('Actor', 'deadlock-actor@example.test', 'hash', 'admin');
    await createAdmin('Other', 'deadlock-other@example.test', 'hash', 'admin');
    const { rows } = await query<{ id: string }>(`
      INSERT INTO beacon_devices (admin_id, admin_uid, name, platform, arch, app_version, token_hash, capabilities, last_seen_at)
      VALUES ($1, $2, 'Laptop', 'linux', 'amd64', '1.0.0', 'access-deadlock-device', '{approvals}', CURRENT_TIMESTAMP) RETURNING id::text`,
    [actor.id, actor.uid]);
    device = { id: rows[0].id, adminId: actor.id, adminUid: actor.uid } as BeaconDevice;
  });
  afterAll(async () => {
    await query('DELETE FROM admins');
    await closePool();
  });

  /**
   * Makes a change that goes on, with its entry, only once `other` waits for its locks,
   * and expects both to succeed.
   */
  async function meet(change: (within: (client: PoolClient) => Promise<void>) => Promise<unknown>, other: () => Promise<unknown>) {
    let second: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const first = change(async (client) => {
      if (!second) {
        second = Promise.allSettled([other()]);
        await vi.waitFor(async () => expect((await query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows).toHaveLength(1), { timeout: 5_000 });
      }
      await createAuditEntry(actor.id, 'access.deadlock_it', 'test', null, null, null, null, client);
    });
    const [made] = await Promise.allSettled([first]);
    expect([made, ...await second!].map(result => result.status === 'rejected' ? String(result.reason) : 'made')).toEqual(['made', 'made']);
  }

  const createUser = (within: (client: PoolClient) => Promise<void>) =>
    createAdmin('New', 'deadlock-new@example.test', 'hash', 'viewer', [], false, within);

  it('disables an admin who is creating another', async () => {
    await meet(createUser, () => updateAdmin(actor.id, { name: 'Actor', email: actor.email, role: 'admin', disabled: true }));
    expect(await getAdminById(actor.id)).toMatchObject({ disabled: true });
    expect(await getAdminByEmail('deadlock-new@example.test')).not.toBeNull();
  });

  it('deletes an admin who is creating another', async () => {
    await meet(createUser, () => deleteAdmin(actor.id));
    expect(await getAdminById(actor.id)).toBeNull();
    expect(await getAdminByEmail('deadlock-new@example.test')).not.toBeNull();
  });

  it('makes thirty changes to admins at once, none of them twice', async () => {
    const other = (await getAdminByEmail('deadlock-other@example.test'))!;
    const user = await createAdmin('User', 'deadlock-user@example.test', 'hash', 'viewer');
    const audit = (id: number) => async (client: PoolClient) => {
      await createAuditEntry(id, 'access.deadlock_it', 'test', null, null, null, null, client);
    };
    // Each attempt takes a connection.
    let attempts = 0;
    const count = () => { attempts += 1; };
    pool.on('acquire', count);
    const made = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => [
      createAdmin('New', `deadlock-${i}@example.test`, 'hash', 'viewer', [], false, audit(actor.id)),
      // The form sends the email along, whose unique index makes this a lock that audit entries wait for.
      updateAdmin(i % 2 ? actor.id : other.id, { name: `Name ${i}`, email: i % 2 ? actor.email : other.email }, audit(i % 2 ? other.id : actor.id)),
      updateAdmin(user.id, { disabled: i % 2 === 0 }, audit(other.id)),
    ]).flat());
    pool.off('acquire', count);
    expect(made.filter(result => result.status === 'rejected')).toEqual([]);
    expect(attempts).toBe(30);
  });

  it('takes a heartbeat of the device that is approving a request', async () => {
    const request = await createApprovalRequest({
      key: null, purpose: 'login', appName: 'Test', user: actor.email, ip: '192.0.2.1', context: '',
    });
    await meet(within => decideApproval(request.id, device, { decision: 'approve', number: request.number }, within),
      () => registerBeaconAddress({ device, ip: '198.51.100.9', prefix: 32, family: 4, leaseMinutes: 30 }));
    expect(await getApprovalStatus(request.id, { adminId: actor.id, purpose: 'login' })).toMatchObject({ status: 'approved' });
    expect((await query('SELECT 1 FROM host_security_known_addresses WHERE beacon_device_id = $1 AND is_current', [device.id])).rows).toHaveLength(1);
  });

  it('deletes an admin who is adding a Beacon device', async () => {
    await meet(within => createBeaconAuthorization({
      adminId: actor.id, adminUid: actor.uid, challenge: 'challenge', redirectUri: 'http://127.0.0.1:49152/callback',
      device: { name: 'Second', platform: 'linux', arch: 'amd64', appVersion: '1.0.0' },
    }, async (client) => {
      await within(client);
      await endApprovalBypass(actor.id, client);
    }), () => deleteAdmin(actor.id));
    expect(await getAdminById(actor.id)).toBeNull();
    expect((await query('SELECT 1 FROM beacon_authorizations WHERE admin_id = $1', [actor.id])).rows).toHaveLength(0);
  });

  it('deletes an admin who is extending SSH access to their address', async () => {
    await createSshAccessGrants({ adminId: actor.id, networks: [], agentId: null, hostLabels: {}, reason: '', expiresAt: null }, null);
    await admitOwnAddress(actor.id, '198.51.100.9', 60);
    await meet(within => admitOwnAddress(actor.id, '198.51.100.9', 120, within), () => deleteAdmin(actor.id));
    expect(await getAdminById(actor.id)).toBeNull();
    expect((await query('SELECT 1 FROM ssh_access_grants WHERE owner_admin_id = $1', [actor.id])).rows).toHaveLength(0);
  });
});
