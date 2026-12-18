/**
 * DKIM selector staging against a REAL Postgres, checked with the query Robin
 * signs with (Robin's default `signingQuery`). Skipped by default; run like
 * the other *.integration.test.ts files, one at a time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeSchema } from '../schema.js';
import { closePool, query } from '../connection.js';
import { decryptStoredSecret } from './secret-crypto.js';
import {
  createDkimDomain,
  getActiveDkimSigningKeyForDomain,
  getDkimDomain,
  listActiveDkimSigningKeys,
  listDeliveredDkimSigningKeys,
  listDkimSelectors,
  promoteStagedSelector,
  revokeSelector,
} from './rspamd.js';
import { createOrRotateDkimKey, runRspamdDkimMaintenance } from '../../services/rspamd.js';

const RUN = process.env.ROLLUP_IT_DB === '1';

// Robin's default signingQuery (robin cfg/rspamd.json5), with ? as $1.
const ROBIN_SIGNING_QUERY = `SELECT COALESCE(d.sign_domain, d.domain) AS domain, s.selector FROM rspamd_dkim_domains d JOIN rspamd_dkim_selectors s ON s.domain_id = d.id WHERE d.enabled = TRUE AND d.domain = $1 AND s.state = 'active' ORDER BY s.activated_at DESC, s.created_at DESC, s.id DESC LIMIT 1`;

async function robinSignsWith(domain: string): Promise<string | null> {
  const result = await query<{ selector: string }>(ROBIN_SIGNING_QUERY, [domain]);
  return result.rows[0]?.selector ?? null;
}

async function insertActive(domainId: number, selector: string, activatedDaysAgo: number): Promise<void> {
  await query(
    `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state, private_key_enc, activated_at)
     VALUES ($1, $2, 'v=DKIM1; k=rsa; p=OLD', 'OLD', 'active', 'sealed-old', CURRENT_TIMESTAMP - make_interval(days => $3))`,
    [domainId, selector, activatedDaysAgo]
  );
}

describe.skipIf(!RUN)('DKIM selector staging (integration)', () => {
  beforeAll(async () => {
    await initializeSchema();
  }, 120000);
  beforeEach(async () => {
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain LIKE '%.staging.test'`);
  });
  afterAll(async () => {
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain LIKE '%.staging.test'`);
    await closePool();
  });

  it('stages a due domain\'s new key while Robin keeps signing with the current one, until it is promoted', async () => {
    const domain = await createDkimDomain({
      domain: 'due.staging.test', signDomain: 'due.staging.test', autoRotateEnabled: true, rotateIntervalDays: 30, retainOldDays: 7,
    });
    await insertActive(domain.id, 'old', 40);

    await runRspamdDkimMaintenance();

    const staged = (await listDkimSelectors(domain.id)).find((selector) => selector.state === 'staged');
    expect(staged).toBeDefined();
    expect(staged!.hasPrivateKey).toBe(true);
    expect(staged!.activatedAt).toBeNull();
    // No TXT record for a .test name: the new key waits.
    expect(staged!.dnsVerifiedAt).toBeNull();
    expect(await robinSignsWith('due.staging.test')).toBe('old');
    expect((await getDkimDomain(domain.id))).toMatchObject({ activeSelector: 'old', stagedSelector: staged!.selector });

    // A second run does not stage another key for the same domain.
    await runRspamdDkimMaintenance();
    expect((await listDkimSelectors(domain.id)).filter((selector) => selector.state === 'staged')).toHaveLength(1);

    // Staged keys go to signers, but rspamd's selector map holds active keys only.
    expect((await listActiveDkimSigningKeys()).filter((key) => key.domain === 'due.staging.test').map((key) => key.selector)).toEqual(['old']);
    expect((await listDeliveredDkimSigningKeys()).filter((key) => key.domain === 'due.staging.test').map((key) => [key.selector, key.state]))
      .toEqual([[staged!.selector, 'staged'], ['old', 'active']].sort());
    expect((await getActiveDkimSigningKeyForDomain('DUE.Staging.Test'))?.selector).toBe('old');

    const promoted = await promoteStagedSelector(staged!.id);
    expect(promoted).toMatchObject({ selector: staged!.selector, state: 'active' });
    expect(promoted!.activatedAt).toBeInstanceOf(Date);
    expect(await robinSignsWith('due.staging.test')).toBe(staged!.selector);
    const old = (await listDkimSelectors(domain.id)).find((selector) => selector.selector === 'old');
    expect(old).toMatchObject({ state: 'retired' });
    expect(old!.purgeAfter!.getTime() - old!.retiredAt!.getTime()).toBe(7 * 86400 * 1000);
    // Promoted once only.
    expect(await promoteStagedSelector(staged!.id)).toBeNull();
  }, 60000);

  it('retires the old key in the same transaction that activates the new one', async () => {
    const domain = await createDkimDomain({ domain: 'atomic.staging.test', signDomain: 'atomic.staging.test' });
    await insertActive(domain.id, 'old', 1);
    const staged = await createOrRotateDkimKey(domain.id, 'rotate', { checkSoon: false });
    expect(staged.state).toBe('staged');

    // Make activating the new key fail after the old one was retired.
    await query(`
      CREATE OR REPLACE FUNCTION dkim_staging_test_refuse() RETURNS trigger AS $$
      BEGIN
        IF NEW.state = 'active' AND NEW.selector = '${staged.selector}' THEN
          RAISE EXCEPTION 'refused by test';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await query(`CREATE TRIGGER dkim_staging_test_refuse BEFORE UPDATE ON rspamd_dkim_selectors
                 FOR EACH ROW EXECUTE FUNCTION dkim_staging_test_refuse()`);
    try {
      await expect(promoteStagedSelector(staged.id)).rejects.toThrow('refused by test');
    } finally {
      await query(`DROP TRIGGER IF EXISTS dkim_staging_test_refuse ON rspamd_dkim_selectors`);
      await query(`DROP FUNCTION IF EXISTS dkim_staging_test_refuse()`);
    }
    // Nothing changed: the old key still signs, the new one still waits.
    expect(await robinSignsWith('atomic.staging.test')).toBe('old');
    expect((await listDkimSelectors(domain.id)).map((selector) => [selector.selector, selector.state]))
      .toEqual([[staged.selector, 'staged'], ['old', 'active']]);

    await promoteStagedSelector(staged.id);
    expect(await robinSignsWith('atomic.staging.test')).toBe(staged.selector);
    const states = await query<{ state: string; count: string }>(
      `SELECT state, COUNT(*) AS count FROM rspamd_dkim_selectors WHERE domain_id = $1 GROUP BY state ORDER BY state`,
      [domain.id]
    );
    expect(states.rows).toEqual([{ state: 'active', count: '1' }, { state: 'retired', count: '1' }]);
  }, 60000);

  it('keeps a retired key on signers until its purge time, and drops a revoked staged key at once', async () => {
    const domain = await createDkimDomain({ domain: 'purge.staging.test', signDomain: 'purge.staging.test', retainOldDays: 7 });
    await query(
      `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state, private_key_enc, retired_at, purge_after)
       VALUES ($1, 'kept', 't', 'p', 'retired', 'sealed', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + INTERVAL '1 day'),
              ($1, 'expired', 't', 'p', 'retired', 'sealed', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP - INTERVAL '1 minute')`,
      [domain.id]
    );
    const staged = await createOrRotateDkimKey(domain.id, 'initial', { checkSoon: false });
    expect(decryptStoredSecret((await listDeliveredDkimSigningKeys()).find((key) => key.selector === staged.selector)!.privateKeyEnc))
      .toContain('BEGIN PRIVATE KEY');

    const delivered = () => listDeliveredDkimSigningKeys()
      .then((keys) => keys.filter((key) => key.domain === 'purge.staging.test').map((key) => key.selector).sort());
    expect(await delivered()).toEqual([staged.selector, 'kept'].sort());

    expect(await revokeSelector(staged.id)).toBe(true);
    expect(await delivered()).toEqual(['kept']);

    await runRspamdDkimMaintenance();
    const selectors = await listDkimSelectors(domain.id);
    expect(selectors.find((selector) => selector.selector === 'expired')?.hasPrivateKey).toBe(false);
    expect(selectors.find((selector) => selector.selector === staged.selector)?.hasPrivateKey).toBe(false);
    expect(selectors.find((selector) => selector.selector === 'kept')?.hasPrivateKey).toBe(true);
    // No active key: Robin finds nothing to sign with, as before.
    expect(await getActiveDkimSigningKeyForDomain('purge.staging.test')).toBeNull();
  }, 60000);
});
