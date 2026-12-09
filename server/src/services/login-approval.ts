/**
 * Approval in Robin Beacon for Robin Admin's own sign-ins and new Beacon devices.
 */

import { getConfig } from '../db/queries/config.js';
import {
  APPROVAL_UNAVAILABLE, ApprovalError, approvalBypassActive, hasEnrolledApprovalDevice, isKnownAddressFor,
} from '../db/queries/approvals.js';
import { requestApproval } from './approvals.js';

export const ROBIN_ADMIN_APP_NAME = 'Robin Admin';

export const enrollmentContext = (deviceName: string) => `Add device: ${deviceName}`;

const approvalOn = (mode: string | undefined) => mode === 'unknown' || mode === 'always';

export type ApprovalStart =
  | { kind: 'skip' }
  | { kind: 'pending'; id: string; number: number; expiresAt: Date }
  | { kind: 'refused'; message: string };

/** Starts approval for a sign-in whose password was correct. */
export async function startLoginApproval(admin: { id: number; email: string }, ip: string): Promise<ApprovalStart> {
  const settings = await getConfig();
  if (!approvalOn(settings.beaconLoginApproval) || await approvalBypassActive(admin.id)) return { kind: 'skip' };
  if (settings.beaconLoginApproval === 'unknown' && await isKnownAddressFor(admin.id, ip)) return { kind: 'skip' };
  try {
    const request = await requestApproval({
      key: null, purpose: 'login', appName: ROBIN_ADMIN_APP_NAME, user: admin.email, ip, context: 'Sign-in',
    });
    return { kind: 'pending', id: request.id, number: request.number, expiresAt: request.expiresAt };
  } catch (error) {
    if (!(error instanceof ApprovalError) || error.message !== APPROVAL_UNAVAILABLE) throw error;
    // A user whose Beacon is only offline still needs it, or a stolen password
    // would work whenever their devices sleep.
    if (await hasEnrolledApprovalDevice(admin.id)) {
      return { kind: 'refused', message: 'Open Robin Beacon on your device to approve this sign-in, or ask an administrator to allow a sign-in without it.' };
    }
    return settings.beaconLoginApprovalRequired
      ? { kind: 'refused', message: 'Sign-in needs approval in Robin Beacon. Ask an administrator to allow a sign-in without it.' }
      : { kind: 'skip' };
  }
}

/**
 * Decides whether a signed-in user may enroll a new Beacon device. While
 * sign-in approval is on, a device must be approved on one the user already
 * has; a first device needs a known address or an administrator's allowance.
 */
export async function startEnrollmentApproval(
  admin: { id: number; email: string }, ip: string, deviceName: string,
): Promise<ApprovalStart> {
  const settings = await getConfig();
  if (!approvalOn(settings.beaconLoginApproval) || await approvalBypassActive(admin.id)) return { kind: 'skip' };
  if (!await hasEnrolledApprovalDevice(admin.id)) {
    return await isKnownAddressFor(admin.id, ip) ? { kind: 'skip' } : {
      kind: 'refused',
      message: 'Add your first Robin Beacon device from a known address, or ask an administrator to allow it.',
    };
  }
  try {
    const request = await requestApproval({
      key: null, purpose: 'enroll', appName: ROBIN_ADMIN_APP_NAME, user: admin.email, ip, context: enrollmentContext(deviceName),
    });
    return { kind: 'pending', id: request.id, number: request.number, expiresAt: request.expiresAt };
  } catch (error) {
    if (!(error instanceof ApprovalError) || error.message !== APPROVAL_UNAVAILABLE) throw error;
    return { kind: 'refused', message: 'Open Robin Beacon on a device you already use, to approve this one.' };
  }
}
