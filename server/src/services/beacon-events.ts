/**
 * Robin Beacon's event long-poll: one request per device that returns as soon
 * as the device has something to show.
 */

import { listBeaconAlertFeed } from '../db/queries/alerts.js';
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
}

const openPolls = new Map<string, LongPoll>();
let stopping = false;

/** Re-checks every open poll now, after this process accepted a Beacon alert. */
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
 */
export function pollBeaconEvents(
  device: { id: string; alerts: boolean },
  alertsAfter: number | null,
  waitMs: number,
): { events: Promise<BeaconEvents>; cancel: () => void } {
  openPolls.get(device.id)?.cancel();
  const poll = new LongPoll(CHECK_INTERVAL_MS);
  if (stopping) poll.cancel();
  openPolls.set(device.id, poll);
  let latest: BeaconEvents = { alerts: null };
  const events = poll.wait(waitMs, async () => {
    if (!device.alerts) return null;
    const alerts = await alertEvents(alertsAfter);
    latest = { alerts };
    // A reset feed (cursor behind ours) is returned too, so the device resynchronizes.
    const ready = alertsAfter === null || alerts.items.length > 0 || alerts.cursor < alertsAfter;
    return ready ? latest : null;
  }).then(result => result ?? latest).finally(() => {
    if (openPolls.get(device.id) === poll) openPolls.delete(device.id);
  });
  return { events, cancel: () => poll.cancel() };
}
