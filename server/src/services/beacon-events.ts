/**
 * Robin Beacon's event long-poll: one request per device that returns as soon
 * as the device has something to show.
 */

import { listBeaconAlertFeed } from '../db/queries/alerts.js';
import { listPendingApprovals, type ApprovalPrompt } from '../db/queries/approvals.js';
import { buildBeaconAlert } from './alerts/channels.js';
import { LongPoll } from './long-poll.js';

const CHECK_INTERVAL_MS = 2_000;
export const MAX_EVENT_WAIT_SECONDS = 25;

export interface BeaconAlertEvent {
  id: number;
  eventKind: string;
  alertType: string;
  title: string;
  body: string;
  createdAt: Date;
}

export interface BeaconEvents {
  /** Null when the device's user can't receive Robin Admin alerts. */
  alerts: { cursor: number; total: number; items: BeaconAlertEvent[] } | null;
  /** Pending sign-in approvals; null when the device can't show them. */
  approvals: ApprovalPrompt[] | null;
}

const openPolls = new Map<string, LongPoll>();
let stopping = false;

/** Re-checks every open poll now, after this process accepted an alert or changed an approval. */
export function wakeBeaconEventPolls(): void {
  for (const poll of openPolls.values()) poll.wake();
}

export function stopBeaconEventPolls(): void {
  stopping = true;
  for (const poll of openPolls.values()) poll.cancel();
}

async function alertEvents(after: number | null): Promise<NonNullable<BeaconEvents['alerts']>> {
  const feed = await listBeaconAlertFeed(after);
  return {
    cursor: feed.cursor,
    total: feed.total,
    items: feed.alerts.map(alert => ({
      id: alert.id, eventKind: alert.eventKind, alertType: alert.alertType, ...buildBeaconAlert(alert), createdAt: alert.createdAt,
    })),
  };
}

/**
 * Waits up to waitMs for new events. A device has one open poll; a new one
 * replaces it. Without a cursor, the alert feed starts at the current position.
 * approvalsShown lists the approvals the device already shows; the poll returns
 * when the pending set differs from it.
 */
export function pollBeaconEvents(
  device: { id: string; adminId: number; alerts: boolean; approvals: boolean },
  alertsAfter: number | null,
  approvalsShown: string[],
  waitMs: number,
): { events: Promise<BeaconEvents>; cancel: () => void } {
  openPolls.get(device.id)?.cancel();
  const poll = new LongPoll(CHECK_INTERVAL_MS);
  if (stopping) poll.cancel();
  openPolls.set(device.id, poll);
  const shown = [...new Set(approvalsShown)].sort().join(',');
  let latest: BeaconEvents = { alerts: null, approvals: null };
  const events = poll.wait(waitMs, async () => {
    const [alerts, approvals] = await Promise.all([
      device.alerts ? alertEvents(alertsAfter) : null,
      device.approvals ? listPendingApprovals(device.adminId) : null,
    ]);
    latest = { alerts, approvals };
    // A reset feed (cursor behind ours) is returned too, so the device resynchronizes.
    const newAlerts = alerts !== null && (alertsAfter === null || alerts.items.length > 0 || alerts.cursor < alertsAfter);
    const changedApprovals = approvals !== null && approvals.map(item => item.id).sort().join(',') !== shown;
    return newAlerts || changedApprovals ? latest : null;
  }).then(result => result ?? latest).finally(() => {
    if (openPolls.get(device.id) === poll) openPolls.delete(device.id);
  });
  return { events, cancel: () => poll.cancel() };
}
