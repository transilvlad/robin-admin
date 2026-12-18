/**
 * Robin's per-domain DKIM signing counters against a REAL Postgres: stored
 * from Robin's metrics, summed over a day for the DKIM page, and alerted on
 * through the alert evaluator. Skipped by default; run like the other
 * *.integration.test.ts files, one at a time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeSchema } from '../db/schema.js';
import { closePool, query } from '../db/connection.js';
import { createFleetService } from '../db/queries/fleet-services.js';
import { recordFleetServiceObservation } from '../db/queries/fleet-service-observations.js';
import { createAlertWebhook, deleteAlertWebhook } from '../db/queries/alerts.js';
import { createDkimDomain } from '../db/queries/rspamd.js';
import { ingestAgentMetrics } from './metrics-poller.js';
import { listDkimSigningStats } from './rspamd.js';
import { runAlertEvaluation } from './alerts/evaluator.js';

const RUN = process.env.ROLLUP_IT_DB === '1';
const DOMAIN = 'signing.staging.test';
const SIGN_DOMAIN = 'signer.staging.test';
const QUIET_DOMAIN = 'quiet.staging.test';
const UNKNOWN = { signed: null, failures: null, failuresByReason: {} };

function prometheus(lines: string[]): string {
  return ['# TYPE robin_dkim_signed_total counter', ...lines, 'robin_email_receipt_start_total 1'].join('\n');
}

describe.skipIf(!RUN)('Robin DKIM signing counters (integration)', () => {
  const suffix = Date.now().toString(36);
  const services: number[] = [];
  let webhookId: number | null = null;
  let domainId = 0;
  let quietDomainId = 0;

  async function statsFor(id: number) {
    return (await listDkimSigningStats()).find((entry) => entry.domainId === id);
  }

  beforeAll(async () => {
    await initializeSchema();
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain = ANY($1::text[])`, [[DOMAIN, QUIET_DOMAIN]]);
    domainId = (await createDkimDomain({ domain: DOMAIN, signDomain: SIGN_DOMAIN })).id;
    quietDomainId = (await createDkimDomain({ domain: QUIET_DOMAIN, signDomain: QUIET_DOMAIN })).id;
  }, 120000);

  afterAll(async () => {
    if (webhookId !== null) await deleteAlertWebhook(webhookId);
    if (services.length) await query('DELETE FROM fleet_services WHERE id = ANY($1::int[])', [services]);
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain = ANY($1::text[])`, [[DOMAIN, QUIET_DOMAIN]]);
    await closePool();
  });

  it('sums a day of signing for a domain across restarts and new series, and alerts on failures for enabled domains only', async () => {
    const robin = await createFleetService({ serviceId: `robin-dkim-${suffix}`, serviceType: 'robin', name: 'Robin DKIM' });
    services.push(robin.id);
    const target = { id: robin.id, serviceId: robin.serviceId, serviceType: 'robin' as const };

    expect(await statsFor(domainId)).toEqual({ domainId, ...UNKNOWN });

    // Robin counts signed messages, key_missing and signer_failed under the
    // d= domain, and key_unauthorized and lookup_failed under the sender
    // domain. The first sample is the baseline: nothing to measure its
    // counters against.
    await ingestAgentMetrics(target, { prometheus: prometheus([`robin_dkim_signed_total{domain="${SIGN_DOMAIN}"} 10`]) });
    expect(await statsFor(domainId)).toEqual({ domainId, ...UNKNOWN });

    // Failures series appear once Robin first counts one: all of it is new.
    await ingestAgentMetrics(target, { prometheus: prometheus([
      `robin_dkim_signed_total{domain="${SIGN_DOMAIN.toUpperCase()}"} 15`,
      `robin_dkim_signing_failures_total{domain="${SIGN_DOMAIN}",reason="key_missing"} 2`,
      `robin_dkim_signing_failures_total{domain="${DOMAIN}",reason="key_unauthorized"} 1`,
      'robin_dkim_signing_failures_total{domain="unmanaged.staging.test",reason="key_unauthorized"} 5',
    ]) });
    // Robin restarted: its counters started again from zero.
    await ingestAgentMetrics(target, { prometheus: prometheus([
      `robin_dkim_signed_total{domain="${SIGN_DOMAIN}"} 3`,
      `robin_dkim_signing_failures_total{domain="${SIGN_DOMAIN}",reason="key_missing"} 1`,
      `robin_dkim_signing_failures_total{domain="${DOMAIN}",reason="lookup_failed"} 1`,
      // The d= domain's own mail as a sender, which Admin has no DKIM domain
      // for: not this domain's failures.
      `robin_dkim_signing_failures_total{domain="${SIGN_DOMAIN}",reason="lookup_failed"} 6`,
    ]) });

    expect(await statsFor(domainId)).toEqual({
      domainId,
      signed: 8,
      failures: 5,
      failuresByReason: { key_missing: 3, key_unauthorized: 1, lookup_failed: 1 },
    });
    // A domain no Robin counted anything for is unknown, not zero.
    expect(await statsFor(quietDomainId)).toEqual({ domainId: quietDomainId, ...UNKNOWN });

    await recordFleetServiceObservation({ fleetServiceId: robin.id, reachable: true });
    const webhook = await createAlertWebhook({
      name: `DKIM signing ${suffix}`,
      adapter: 'generic',
      webhookUrl: 'https://hooks.example.test/dkim',
      enabled: true,
      subscriptions: [{ alertType: 'dkim_signing_failures', enabled: true, threshold: 0 }],
      consecutiveFailures: 1,
    });
    webhookId = webhook.id;
    expect(await runAlertEvaluation()).toBe(true);

    const { rows: [state] } = await query<{ failing: boolean }>(
      `SELECT failing FROM alert_state WHERE webhook_id = $1 AND fleet_service_id = $2 AND alert_type = 'dkim_signing_failures'`,
      [webhook.id, robin.id]
    );
    expect(state?.failing).toBe(true);
    const { rows: [delivery] } = await query<{ payload_json: { evidence?: { value?: number } } }>(
      `SELECT payload_json FROM alert_deliveries WHERE webhook_id = $1 AND fleet_service_id = $2 ORDER BY id DESC LIMIT 1`,
      [webhook.id, robin.id]
    );
    // Failures of senders that are no enabled DKIM domain are not counted.
    expect(delivery?.payload_json.evidence?.value).toBe(5);

    // A Robin that exports no DKIM counters is unknown, not healthy.
    const older = await createFleetService({ serviceId: `robin-old-${suffix}`, serviceType: 'robin', name: 'Older Robin' });
    services.push(older.id);
    const olderTarget = { id: older.id, serviceId: older.serviceId, serviceType: 'robin' as const };
    await ingestAgentMetrics(olderTarget, { prometheus: 'robin_email_receipt_start_total 1' });
    await ingestAgentMetrics(olderTarget, { prometheus: 'robin_email_receipt_start_total 2' });
    await recordFleetServiceObservation({ fleetServiceId: older.id, reachable: true });
    expect(await runAlertEvaluation()).toBe(true);
    const { rows: [olderState] } = await query<{ failing: boolean; last_observation_key: string }>(
      `SELECT failing, last_observation_key FROM alert_state WHERE webhook_id = $1 AND fleet_service_id = $2 AND alert_type = 'dkim_signing_failures'`,
      [webhook.id, older.id]
    );
    expect(olderState).toMatchObject({ failing: false, last_observation_key: 'missing' });

    // Disabling the domain stops the alert counting its failures.
    await query('UPDATE rspamd_dkim_domains SET enabled = FALSE WHERE domain = $1', [DOMAIN]);
    await recordFleetServiceObservation({ fleetServiceId: robin.id, reachable: true });
    await ingestAgentMetrics(target, { prometheus: prometheus([`robin_dkim_signed_total{domain="${SIGN_DOMAIN}"} 4`]) });
    expect(await runAlertEvaluation()).toBe(true);
    const { rows: [after] } = await query<{ failing: boolean }>(
      `SELECT failing FROM alert_state WHERE webhook_id = $1 AND fleet_service_id = $2 AND alert_type = 'dkim_signing_failures'`,
      [webhook.id, robin.id]
    );
    expect(after?.failing).toBe(false);
  }, 60000);
});
