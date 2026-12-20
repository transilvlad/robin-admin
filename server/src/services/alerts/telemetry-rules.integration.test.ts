/**
 * Telemetry rule evaluation against a REAL Postgres: rule queries run outside
 * any transaction, so a slow metrics store neither trips PostgreSQL's
 * idle-in-transaction timeout nor holds up rule changes. Skipped by default;
 * run like the other *.integration.test.ts files, one at a time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeSchema } from '../../db/schema.js';
import { closePool, query } from '../../db/connection.js';
import { createTelemetryAlertRule, listTelemetryAlertRules } from '../../db/queries/telemetry-alert-rules.js';
import type { TelemetryAlertRuleInput } from '../../types/telemetry-alerts.js';
import { runTelemetryRuleEvaluation, updateTelemetryAlertRuleWithRecoveries } from './telemetry-rules.js';

const RUN = process.env.ROLLUP_IT_DB === '1';

const input: TelemetryAlertRuleInput = {
  name: 'Disk almost full',
  description: null,
  query: 'disk_used_percent',
  comparator: '>',
  threshold: 90,
  forSeconds: 0,
  severity: 'warning',
  enabled: true,
};

async function idleTransactions(): Promise<number> {
  const result = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM pg_stat_activity
     WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
  );
  return result.rows[0].count;
}

describe.skipIf(!RUN)('telemetry rule evaluation (integration)', () => {
  beforeAll(async () => {
    await initializeSchema();
    await query('TRUNCATE telemetry_alert_rules RESTART IDENTITY CASCADE');
  });
  afterAll(async () => {
    await closePool();
  });

  it('holds no transaction open while a rule query runs, and lets the rule change meanwhile', async () => {
    const rule = await createTelemetryAlertRule(input);
    let openWhileQuerying = -1;
    let edited = false;
    const evaluated = await runTelemetryRuleEvaluation(new Date(), async () => {
      openWhileQuerying = await idleTransactions();
      edited = Boolean(await updateTelemetryAlertRuleWithRecoveries(rule.id, { ...input, threshold: 95 }));
      return { series: [{ labels: { host: 'mx1' }, value: 99 }], truncated: false };
    });

    expect(evaluated).toBe(true);
    expect(openWhileQuerying).toBe(0);
    expect(edited).toBe(true);
    // The edit landed while the query ran, so this run leaves the rule to the next one.
    expect(await listTelemetryAlertRules()).toEqual([expect.objectContaining({ threshold: 95, lastEvaluatedAt: null, states: [] })]);
  });

  it('skips a run while another evaluation holds the lock', async () => {
    let nested: boolean | undefined;
    await runTelemetryRuleEvaluation(new Date(), async () => {
      nested = await runTelemetryRuleEvaluation(new Date(), async () => ({ series: [], truncated: false }));
      return { series: [], truncated: false };
    });

    expect(nested).toBe(false);
  });
});
