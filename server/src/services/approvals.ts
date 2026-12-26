/**
 * Sign-in approvals answered in Robin Beacon.
 */

import { createAlertDelivery, listAlertWebhooks } from '../db/queries/alerts.js';
import {
  createApprovalRequest, decideApproval, getApprovalStatus,
  type ApprovalDecision, type ApprovalKey, type ApprovalOwner, type ApprovalPurpose, type ApprovalStatus,
} from '../db/queries/approvals.js';
import { logger } from '../logger.js';
import { applicableWebhooks, securityAlertPayload } from './alerts/host-security.js';
import { wakeBeaconEventPolls } from './beacon-events.js';
import { LongPoll } from './long-poll.js';
import { operationsPolicy } from './operations-settings.js';

const CHECK_INTERVAL_MS = 2_000;
export const MAX_APPROVAL_WAIT_SECONDS = 25;

const openPolls = new Set<LongPoll>();

export async function requestApproval(input: {
  key: ApprovalKey | null; purpose: ApprovalPurpose; appName: string; user: string; ip: string; context: string;
}, onApproved?: Parameters<typeof createApprovalRequest>[1]) {
  const request = await createApprovalRequest(input, onApproved);
  if (request.status === 'pending') wakeBeaconEventPolls();
  return request;
}

/** Waits up to waitMs for a decision. Returns null for a request the owner can't read. */
export function waitForApproval(id: string, owner: ApprovalOwner, waitMs: number) {
  const poll = new LongPoll(CHECK_INTERVAL_MS);
  openPolls.add(poll);
  let latest: Awaited<ReturnType<typeof getApprovalStatus>> = null;
  const result = poll.wait(waitMs, async () => {
    latest = await getApprovalStatus(id, owner);
    return latest && latest.status !== 'pending' ? latest : null;
  }).then(decided => decided ?? latest).finally(() => openPolls.delete(poll));
  return { result, cancel: () => poll.cancel() };
}

export function stopApprovalPolls(): void {
  for (const poll of openPolls) poll.cancel();
}

export async function answerApproval(
  id: string,
  device: { id: string; adminId: number; adminName: string; adminEmail: string },
  decision: ApprovalDecision,
  onApproved?: Parameters<typeof decideApproval>[3],
): Promise<ApprovalStatus> {
  const decided = await decideApproval(id, device, decision, onApproved);
  for (const poll of openPolls) poll.wake();
  // The user's other devices close their prompt.
  wakeBeaconEventPolls();
  if (decided.status === 'reported') {
    await alertReported(id, device, decided).catch(error =>
      logger.warn('Failed to raise the approval report alert', { error: (error as Error).message }));
  }
  return decided.status;
}

async function alertReported(
  id: string,
  device: { adminName: string; adminEmail: string },
  request: { appName: string; ip: string; context: string },
): Promise<void> {
  if (!operationsPolicy().alertsEnabled) return;
  const webhooks = await listAlertWebhooks();
  const now = new Date();
  const summary = `${device.adminName} reported a sign-in to ${request.appName} from ${request.ip} as not theirs`;
  const linkPath = '/administration/access';
  const detail = {
    version: 1, alertType: 'approval_reported', eventKind: 'failure', approvalId: id, appName: request.appName,
    context: request.context, ip: request.ip, user: device.adminEmail, summary, observedAt: now.toISOString(), linkPath,
  };
  for (const webhook of applicableWebhooks(webhooks, 'approval_reported', false, now)) {
    const payload = securityAlertPayload(webhook, {
      alertKey: `approval:${id}`, alertType: 'approval_reported', eventKind: 'failure', title: 'Sign-in approval',
      name: request.appName, summary, detail, tags: { app: request.appName }, linkPath, now,
    });
    if (!payload) continue;
    await createAlertDelivery({
      dedupeKey: `approval:${id}:${webhook.id}`, webhookId: webhook.id, webhookName: webhook.name,
      fleetServiceId: null, serviceId: `approval:${id}`, serviceName: request.appName, serviceType: 'monitoring',
      alertType: 'approval_reported', eventKind: 'failure', adapter: webhook.adapter, payload,
    });
  }
}
