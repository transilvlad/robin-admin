import { createHash } from 'node:crypto';
import { config } from '../../config.js';
import { query } from '../../db/connection.js';
import { createAlertDelivery, listAlertWebhooks } from '../../db/queries/alerts.js';
import { getConfig } from '../../db/queries/config.js';
import { logger } from '../../logger.js';
import { runBackgroundTask } from '../background-tasks.js';
import type { AlertType, AlertWebhook, JsonRecord } from '../../types/alerts.js';
import type { HostSecurityDiff, HostSecuritySectionName } from '../../types/host-security.js';
import { getHostSecurityState, hostSecurityTransaction } from '../host-security.js';
import { buildSentryAlertPayload } from './sentry.js';

const securityTypes = [
  'host_ssh_keys',
  'host_sshd',
  'host_network',
  'host_privilege',
  'host_integrity',
  'host_unknown_login',
  'host_password_login',
  'host_failed_auth_rate',
  'host_patching',
  'host_security_stale',
  'host_ssh_gate_open',
] as const satisfies readonly AlertType[];

type SecurityType = typeof securityTypes[number];
type Signal = {
  key: string;
  type: SecurityType;
  summary: string;
  section?: HostSecuritySectionName;
  eventId?: string;
  expiresAt?: Date;
};
type StoredSignal = {
  alert_type: SecurityType;
  issue_id: string;
  summary: string;
  active: boolean;
  generation: string;
  source_section: HostSecuritySectionName | null;
  expires_at: Date | null;
};

export function hostSecurityDriftSignals(diff: HostSecurityDiff): Signal[] {
  if (diff.baselinePending) return [];
  const signals: Signal[] = [];
  for (const item of diff.items) {
    let type: SecurityType | undefined;
    let summary: string | undefined;
    switch (item.section) {
      case 'sshKeys': {
        type = 'host_ssh_keys';
        const key = item.after ?? item.before;
        if (key) summary = `Authorized key ${key.fingerprint} for ${key.user} ${item.change} (${key.comment || 'no comment'})`;
        break;
      }
      case 'sshd':
        type = 'host_sshd';
        summary = `SSH setting ${item.itemId} changed to ${item.after?.value ?? 'unset'}`;
        break;
      case 'listeners':
        if (item.change === 'added') {
          type = 'host_network';
          summary = `New ${item.after?.protocol} listener on ${item.after?.address}:${item.after?.port ?? `ephemeral ports (${item.after?.process ?? 'unknown process'})`}`;
        }
        break;
      case 'firewall':
        if (item.after?.inbound === 'accept' && item.before?.inbound !== 'accept') {
          type = 'host_network';
          summary = 'Default inbound firewall policy now allows traffic';
        }
        break;
      case 'accounts':
        if (item.change === 'added') {
          type = 'host_privilege';
          summary = `New login account ${item.after?.user}`;
        }
        break;
      case 'privilegedGroups':
        type = 'host_privilege';
        summary = `Membership for group ${item.itemId} ${item.change}`;
        break;
      case 'sudoers':
        if (item.after?.nopasswd && !item.before?.nopasswd) {
          type = 'host_privilege';
          summary = `Passwordless sudo rule added in ${item.after.file}`;
        }
        break;
      case 'integrity':
        type = 'host_integrity';
        summary = `Monitored path ${item.itemId} ${item.change}`;
        break;
    }
    if (type && summary) signals.push({ type, key: item.id, summary, section: item.section });
  }
  return signals;
}

export function unusualHostAuthRate(recent: number, historical: number, historicalMinutes: number): boolean {
  if (historicalMinutes < 15) return false;
  return recent / 5 >= 5 * ((historical + 1) / historicalMinutes);
}

export function applicableWebhooks(webhooks: AlertWebhook[], type: AlertType, recovery: boolean, now: Date) {
  return webhooks.filter(webhook => webhook.enabled && webhook.hasSecret && (!recovery || webhook.notifyRecovery)
    && (!webhook.pausedAt || Boolean(webhook.pausedUntil && webhook.pausedUntil <= now))
    && webhook.subscriptions.some(sub => sub.enabled && sub.alertType === type));
}

/** The payload a destination receives for a security event. */
export function securityAlertPayload(webhook: AlertWebhook, event: {
  alertKey: string; alertType: AlertType; eventKind: 'failure' | 'recovery'; title: string; name: string; summary: string;
  detail: JsonRecord; tags: Record<string, string>; linkPath: string; now: Date;
}): JsonRecord | null {
  if (webhook.adapter === 'sentry') {
    return buildSentryAlertPayload({
      alertKey: event.alertKey, alertType: event.alertType, eventKind: event.eventKind,
      title: event.title, message: event.summary, severity: 'warning',
      tags: event.tags, context: event.detail, linkPath: event.linkPath, occurredAt: event.now,
    });
  }
  if (webhook.adapter === 'slack') {
    const text = `${event.name}: ${event.summary}`.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
    return { text, robin_alert: event.detail };
  }
  return event.detail;
}

function policyDays(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= 3650 ? value : fallback;
}

export async function evaluateHostSecurity(hostId: string, webhooks: AlertWebhook[], alertsEnabled: boolean) {
  await hostSecurityTransaction(async client => {
    const { row, snapshot, diff } = await getHostSecurityState(hostId, client);
    const now = new Date();
    const signals = hostSecurityDriftSignals(diff);
    const patchAge = policyDays('HOST_SECURITY_PATCH_ALERT_DAYS', 7) * 86_400_000;
    const patching = snapshot.sections.patching.items[0]?.value;

    const state = await client.query<{ securitySince: Date | null; stale: boolean }>(`
      SELECT security_upgrades_since AS "securitySince",
        last_received_at < CURRENT_TIMESTAMP - make_interval(secs => interval_seconds * 3) AS stale
      FROM host_security_hosts WHERE agent_id = $1`, [hostId]);
    if (state.rows[0].stale) {
      signals.push({ type: 'host_security_stale', key: 'heartbeat', summary: 'Host security telemetry is stale' });
    }
    const gate = await client.query<{ mode: string | null; error: string | null }>(`
      SELECT ssh_gate_json->>'mode' AS mode, ssh_gate_json->>'error' AS error FROM fleet_agents
      WHERE agent_id = $1 AND (ssh_gate_json->>'enabled')::boolean`, [hostId]);
    const gateMode = gate.rows[0]?.mode;
    if (gateMode === 'open_outage' || gateMode === 'open_error') {
      const reason = gateMode === 'open_outage' ? 'Robin Admin was unreachable' : gate.rows[0].error ?? 'an error';
      signals.push({ type: 'host_ssh_gate_open', key: 'ssh-gate', summary: `SSH gate is open: ${reason}` });
    }
    if (patching?.rebootSince && now.getTime() - Date.parse(patching.rebootSince) >= patchAge) {
      signals.push({ type: 'host_patching', key: 'reboot', section: 'patching', summary: 'A system reboot has been pending past the configured deadline' });
    }
    const securitySince = state.rows[0].securitySince;
    if (securitySince && now.getTime() - securitySince.getTime() >= patchAge) {
      signals.push({ type: 'host_patching', key: 'upgrades', section: 'patching', summary: 'Security upgrades have been pending past the configured deadline' });
    }

    const logins = await client.query<{
      event: { type: 'login' | 'mailbox_login'; user?: string; sourceIp?: string };
      id: string;
      type: 'host_unknown_login' | 'host_password_login';
      expiresAt: Date;
    }>(`
      SELECT e.event, e.event_id AS id, alert.type, e.observed_at + interval '24 hours' AS "expiresAt"
      FROM host_security_events e
      CROSS JOIN LATERAL (
        SELECT 'host_unknown_login' AS type WHERE e.known_address_id IS NULL
        UNION ALL
        SELECT 'host_password_login' AS type
        WHERE e.event->>'type' = 'login' AND e.event->>'authMethod' = 'password'
      ) alert
      WHERE e.agent_id = $1 AND e.observed_at >= CURRENT_TIMESTAMP - interval '24 hours'
        AND e.event->>'type' IN ('login', 'mailbox_login')
        AND NOT EXISTS (
          SELECT 1 FROM host_security_alert_states s
          WHERE s.agent_id = e.agent_id AND s.alert_type = alert.type AND s.issue_id = e.event_id
        )
      ORDER BY e.observed_at, e.event_id, alert.type LIMIT 1000`, [hostId]);
    // These alerts stay active for the 24-hour observation window.
    for (const { event, id, type, expiresAt } of logins.rows) {
      const summary = `${event.type === 'mailbox_login' ? 'Successful mailbox sign-in' : 'Successful login'} for ${event.user ?? 'unknown user'} from ${event.sourceIp ?? 'unknown address'}`;
      signals.push({ type, key: id, eventId: id, expiresAt,
        summary: type === 'host_password_login' ? `Password login. ${summary}` : summary });
    }
    const auth = await client.query<{ recent: number; historical: number; minutes: number }>(`
      SELECT COALESCE(sum(invalid_user + failed_key + failed_password) FILTER
          (WHERE minute >= date_trunc('minute', CURRENT_TIMESTAMP) - interval '5 minutes'), 0)::float8 AS recent,
        COALESCE(sum(invalid_user + failed_key + failed_password) FILTER
          (WHERE minute < date_trunc('minute', CURRENT_TIMESTAMP) - interval '5 minutes'), 0)::float8 AS historical,
        count(*) FILTER (WHERE minute < date_trunc('minute', CURRENT_TIMESTAMP) - interval '5 minutes')::int AS minutes
      FROM host_security_counters WHERE agent_id = $1 AND minute >= CURRENT_TIMESTAMP - interval '7 days'`, [hostId]);
    const { recent, historical, minutes } = auth.rows[0];
    if (unusualHostAuthRate(recent, historical, minutes)) {
      signals.push({ type: 'host_failed_auth_rate', key: 'failures', summary: `${recent} failed authentications over five minutes exceeds the host's rolling rate` });
    }

    const existing = await client.query<StoredSignal>(
      `SELECT alert_type, issue_id, summary, active, generation::text, source_section, expires_at
       FROM host_security_alert_states WHERE agent_id = $1 AND (expires_at IS NULL OR (active AND expires_at <= CURRENT_TIMESTAMP))`,
      [hostId],
    );
    const byIdentity = new Map(existing.rows.map(entry => [`${entry.alert_type}:${entry.issue_id}`, entry]));
    const current = new Map<string, Signal & { id: string }>(signals.map(signal => {
      const id = signal.eventId ?? createHash('sha256').update(signal.key).digest('hex');
      return [`${signal.type}:${id}`, { ...signal, id }] as const;
    }));
    const observedIds = new Map<HostSecuritySectionName, Set<string>>();
    function recoverable(source: StoredSignal) {
      if (source.expires_at) return source.expires_at <= now;
      const name = source.source_section;
      if (!name) return true;
      const section = snapshot.sections[name];
      if (section.status !== 'ok') return false;
      if (section.complete) return true;
      let ids = observedIds.get(name);
      if (!ids) {
        ids = new Set(section.items.map(item => createHash('sha256').update(`${name}:${item.id}`).digest('hex')));
        observedIds.set(name, ids);
      }
      return ids.has(source.issue_id);
    }
    const transitions = [
      ...[...current].filter(([id]) => !byIdentity.get(id)?.active)
        .map(([id, value]) => ({ ...value, old: byIdentity.get(id), kind: 'failure' as const })),
      ...[...byIdentity].filter(([id, old]) => old.active && !current.has(id) && recoverable(old))
        .map(([, old]) => ({ id: old.issue_id, type: old.alert_type, summary: old.summary, old,
        section: old.source_section ?? undefined, expiresAt: old.expires_at ?? undefined, kind: 'recovery' as const })),
    ];
    for (const signal of transitions) {
      const generation = (BigInt(signal.old?.generation ?? now.getTime()) + 1n).toString();
      await client.query(`
        INSERT INTO host_security_alert_states (agent_id, alert_type, issue_id, summary, generation, active, source_section, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (agent_id, alert_type, issue_id) DO UPDATE
        SET summary = EXCLUDED.summary, generation = EXCLUDED.generation, active = EXCLUDED.active,
            changed_at = CURRENT_TIMESTAMP`,
      [hostId, signal.type, signal.id, signal.summary, generation, signal.kind === 'failure', signal.section ?? null, signal.expiresAt ?? null]);
      if (!alertsEnabled) continue;
      const summary = signal.kind === 'failure' ? signal.summary : `Recovered: ${signal.summary}`;
      const linkPath = `/fleet/security/${encodeURIComponent(hostId)}`;
      const detail: JsonRecord = {
        version: 1, alertType: signal.type, eventKind: signal.kind, hostId, hostName: row.name,
        summary, snapshotId: snapshot.id, baselineRevision: diff.baselineRevision, observedAt: now.toISOString(), linkPath,
      };
      for (const webhook of applicableWebhooks(webhooks, signal.type, signal.kind === 'recovery', now)) {
        const payload = securityAlertPayload(webhook, {
          alertKey: `host-security:${hostId}:${signal.type}:${signal.id}`, alertType: signal.type, eventKind: signal.kind, title: 'Host security',
          name: row.name, summary, detail, tags: { hostId }, linkPath, now,
        });
        if (!payload) continue;
        await createAlertDelivery({
          dedupeKey: `host-security:${hostId}:${signal.type}:${signal.id}:${generation}:${webhook.id}`,
          webhookId: webhook.id, webhookName: webhook.name, fleetServiceId: null, serviceId: hostId,
          serviceName: row.name, serviceType: 'monitoring', alertType: signal.type, eventKind: signal.kind,
          adapter: webhook.adapter, payload, client,
        });
      }
    }
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let active = false;
let lastPrune = 0;

function runHostSecurityScheduler(): Promise<void> {
  return runBackgroundTask(runHostSecuritySchedulerWork);
}

async function runHostSecuritySchedulerWork(): Promise<void> {
  if (active) return;
  active = true;
  try {
    const { rows } = await query<{ agent_id: string }>('SELECT agent_id FROM host_security_hosts ORDER BY agent_id');
    if (rows.length) {
      const [webhooks, runtime] = await Promise.all([listAlertWebhooks(), getConfig()]);
      for (const host of rows) {
        try { await evaluateHostSecurity(host.agent_id, webhooks, runtime.alertsEnabled); }
        catch (error) { logger.warn('Host security evaluation failed', { hostId: host.agent_id, error: (error as Error).message }); }
      }
    }
    if (Date.now() - lastPrune >= 3_600_000) {
      await hostSecurityTransaction(async client => {
        const historyDays = Math.max(90, policyDays('HOST_SECURITY_RETENTION_DAYS', 90));
        await client.query(`DELETE FROM host_security_snapshots WHERE received_at < CURRENT_TIMESTAMP - make_interval(days => $1)
          AND id NOT IN (SELECT snapshot_id FROM host_security_hosts)`, [historyDays]);
        await client.query(`DELETE FROM host_security_approvals WHERE approved_at < CURRENT_TIMESTAMP - make_interval(days => $1)
          AND (agent_id, revision) NOT IN (SELECT agent_id, baseline_revision FROM host_security_hosts)`, [historyDays]);
        await client.query('DELETE FROM host_security_events WHERE observed_at < CURRENT_TIMESTAMP - make_interval(days => $1)', [config.logs.retentionDays]);
        await client.query('DELETE FROM host_security_counters WHERE minute < CURRENT_TIMESTAMP - make_interval(days => $1)', [config.logs.retentionDays]);
        await client.query('DELETE FROM host_security_event_batches WHERE received_at < CURRENT_TIMESTAMP - make_interval(days => $1)', [config.logs.retentionDays]);
        await client.query(`DELETE FROM host_security_known_addresses WHERE source = 'beacon'
          AND expires_at < CURRENT_TIMESTAMP - make_interval(days => $1)`, [config.logs.retentionDays]);
        await client.query('DELETE FROM beacon_authorizations WHERE expires_at < CURRENT_TIMESTAMP');
        await client.query(`DELETE FROM host_security_alert_states
          WHERE NOT active AND changed_at < CURRENT_TIMESTAMP - make_interval(days => $1)`, [config.logs.retentionDays]);
      });
      lastPrune = Date.now();
    }
  } catch (error) {
    logger.error('Host security evaluation cycle failed', { error: (error as Error).message });
  } finally {
    active = false;
  }
}

export function startHostSecurityScheduler() {
  if (!timer) timer = setInterval(() => { void runHostSecurityScheduler(); }, 60_000);
}

export function stopHostSecurityScheduler() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
