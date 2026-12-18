/**
 * Schema upgrades against a REAL Postgres: columns added after a table first
 * shipped must also appear on existing installs, not only in CREATE TABLE.
 * Skipped by default; run like the other *.integration.test.ts files.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { initializeSchema } from './schema.js';
import { closePool, query } from './connection.js';

const RUN = process.env.ROLLUP_IT_DB === '1';

const LATE_COLUMNS: Array<[table: string, column: string]> = [
  ['fleet_agents', 'services_json'],
  ['fleet_services', 'software_version'],
  ['rspamd_dkim_selectors', 'private_key_enc'],
  ['rspamd_dkim_selectors', 'dns_verified_at'],
  ['rspamd_dkim_selectors', 'delivered_at'],
  ['robin_metrics_history', 'dkim_signing'],
  ['robin_metrics_history', 'dkim_signing_increase'],
  ['telemetry_alert_states', 'issue_id'],
  ['alert_deliveries', 'telemetry_alert_issue_id'],
  ['alert_deliveries', 'telemetry_alert_issue_revision'],
  ['telemetry_alert_issue_events', 'actor_name'],
  ['telemetry_alert_issue_events', 'expires_at'],
];

async function hasColumn(table: string, column: string): Promise<boolean> {
  const result = await query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2
     ) AS present`,
    [table, column]
  );
  return result.rows[0]?.present === true;
}

describe.skipIf(!RUN)('schema upgrades (integration)', () => {
  afterAll(async () => {
    await closePool();
  });

  it('adds late columns to tables created by an older release', async () => {
    await initializeSchema();
    for (const [table, column] of LATE_COLUMNS) {
      await query(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${column}`);
    }

    await initializeSchema();

    for (const [table, column] of LATE_COLUMNS) {
      expect(await hasColumn(table, column), `${table}.${column}`).toBe(true);
    }
  }, 120000);

  it('drops the key file path an older release required, so new DKIM keys get in', async () => {
    await initializeSchema();
    await query(`ALTER TABLE rspamd_dkim_selectors ADD COLUMN IF NOT EXISTS private_key_relpath TEXT NOT NULL DEFAULT ''`);
    await query(`ALTER TABLE rspamd_dkim_selectors ALTER COLUMN private_key_relpath DROP DEFAULT`);

    try {
      await initializeSchema();

      expect(await hasColumn('rspamd_dkim_selectors', 'private_key_relpath')).toBe(false);
      const domain = await query<{ id: number }>(
        `INSERT INTO rspamd_dkim_domains (domain, sign_domain) VALUES ('relpath.upgrade.test', 'relpath.upgrade.test') RETURNING id`
      );
      await query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state, private_key_enc)
         VALUES ($1, 's1', 'v=DKIM1; k=rsa; p=AAAA', 'AAAA', 'staged', 'sealed')`,
        [domain.rows[0].id]
      );
    } finally {
      await query(`ALTER TABLE rspamd_dkim_selectors DROP COLUMN IF EXISTS private_key_relpath`);
      await query(`DELETE FROM rspamd_dkim_domains WHERE domain = 'relpath.upgrade.test'`);
    }
  }, 120000);

  it('keeps active DKIM selectors active and adds the staged state to an older table', async () => {
    await initializeSchema();
    // The table as an older release made it: no staged state, no DNS or delivery times.
    await query(`ALTER TABLE rspamd_dkim_selectors DROP CONSTRAINT IF EXISTS rspamd_dkim_selectors_state_check`);
    await query(`ALTER TABLE rspamd_dkim_selectors DROP COLUMN IF EXISTS dns_verified_at, DROP COLUMN IF EXISTS delivered_at`);
    await query(`ALTER TABLE rspamd_dkim_selectors ADD CONSTRAINT rspamd_dkim_selectors_state_check CHECK (state IN ('active', 'retired', 'revoked'))`);
    const domain = await query<{ id: number }>(
      `INSERT INTO rspamd_dkim_domains (domain, sign_domain) VALUES ('staged.upgrade.test', 'staged.upgrade.test') RETURNING id`
    );
    const domainId = domain.rows[0].id;

    try {
      await query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state, private_key_enc)
         VALUES ($1, 'old', 'v=DKIM1; k=rsa; p=AAAA', 'AAAA', 'retired', 'sealed'),
                ($1, 'current', 'v=DKIM1; k=rsa; p=BBBB', 'BBBB', 'active', 'sealed')`,
        [domainId]
      );
      await expect(query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state)
         VALUES ($1, 'early', 'v=DKIM1; k=rsa; p=CCCC', 'CCCC', 'staged')`,
        [domainId]
      )).rejects.toThrow();

      await initializeSchema();

      const states = await query<{ selector: string; state: string; dns_verified_at: Date | null; delivered_at: Date | null }>(
        `SELECT selector, state, dns_verified_at, delivered_at FROM rspamd_dkim_selectors WHERE domain_id = $1 ORDER BY selector`,
        [domainId]
      );
      expect(states.rows).toEqual([
        { selector: 'current', state: 'active', dns_verified_at: null, delivered_at: null },
        { selector: 'old', state: 'retired', dns_verified_at: null, delivered_at: null },
      ]);
      await query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state, private_key_enc)
         VALUES ($1, 'next', 'v=DKIM1; k=rsa; p=CCCC', 'CCCC', 'staged', 'sealed')`,
        [domainId]
      );
      // One staged key per domain at a time, like one active key.
      await expect(query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state)
         VALUES ($1, 'another', 'v=DKIM1; k=rsa; p=DDDD', 'DDDD', 'staged')`,
        [domainId]
      )).rejects.toThrow();
      await expect(query(
        `INSERT INTO rspamd_dkim_selectors (domain_id, selector, public_key_txt, public_key_p, state)
         VALUES ($1, 'bogus', 'v=DKIM1; k=rsa; p=EEEE', 'EEEE', 'pending')`,
        [domainId]
      )).rejects.toThrow();

      // A second start finds the constraint current and leaves it alone.
      await initializeSchema();
      const checks = await query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'rspamd_dkim_selectors'::regclass AND contype = 'c'`
      );
      expect(checks.rows.map((row) => row.conname)).toEqual(['rspamd_dkim_selectors_state_check']);
    } finally {
      await query(`DELETE FROM rspamd_dkim_domains WHERE id = $1`, [domainId]);
    }
  }, 120000);
});
