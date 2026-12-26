import { Router, type Request, type Response, type NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import ipaddr from 'ipaddr.js';
import { validate as isUuid } from 'uuid';
import { getConfig } from '../db/queries/config.js';
import {
  authenticateBeaconToken, BeaconError, createBeaconAuthorization, exchangeBeaconAuthorization,
  listBeaconDevices, registerBeaconAddress, revokeBeaconDevice, type BeaconDevice, type BeaconMetadata,
} from '../db/queries/beacon.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/rbac.js';
import { AuditActions, logAudit, transactionAudit } from '../middleware/audit.js';
import { getClientRateKey, getTrustedClientIp, ipMatchesCidrs, isTrustedProxy, parseList } from '../middleware/security.js';
import { MAX_EVENT_WAIT_SECONDS, pollBeaconEvents } from '../services/beacon-events.js';
import {
  APPROVAL_NUMBER_MAX, APPROVAL_NUMBER_MIN, ApprovalError, consumeApproval, endApprovalBypass, type ApprovalDecision,
} from '../db/queries/approvals.js';
import { answerApproval, MAX_APPROVAL_WAIT_SECONDS, waitForApproval } from '../services/approvals.js';
import { enrollmentContext, startEnrollmentApproval } from '../services/login-approval.js';
import { beaconReleaseVersion } from '../services/beacon-release.js';

export const beaconRoutes = Router();
export const beaconProfileRoutes = Router();
export const beaconAdminRoutes = Router();

function fail(status: number, message: string): never {
  throw new BeaconError(status, message);
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'Expected an object');
  return body as Record<string, unknown>;
}

function text(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail(400, `Invalid ${name}`);
  }
  return value;
}

export function validateBeaconRedirect(value: unknown): string {
  const uri = text(value, 'redirect URI', 256);
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/callback$/.exec(uri);
  if (!match || Number(match[1]) > 65535) return fail(400, 'Redirect URI must be a loopback callback with an explicit port');
  return uri;
}

function metadata(input: Record<string, unknown>): BeaconMetadata {
  const name = text(input.name, 'device name', 80).trim();
  const platform = text(input.platform, 'platform', 24);
  const arch = text(input.arch, 'architecture', 24);
  const appVersion = text(input.appVersion, 'app version', 40);
  if (!name || !['windows', 'darwin', 'linux'].includes(platform) || !['amd64', 'arm64'].includes(arch)
    || !/^[A-Za-z0-9.+_-]+$/.test(appVersion)) return fail(400, 'Invalid device details');
  return { name, platform: platform as BeaconMetadata['platform'], arch: arch as BeaconMetadata['arch'], appVersion };
}

function sessionUser(req: Request) {
  if (req.apiKey || !req.session?.admin?.uid) return fail(401, 'Browser sign-in required');
  return req.session.admin;
}

function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch((error: unknown) => {
      if (error instanceof BeaconError) res.status(error.status).json({ success: false, error: error.message });
      else next(error);
    });
  };
}

function authenticatedDevice(res: Response): BeaconDevice {
  return res.locals.beaconDevice as BeaconDevice;
}

function requireDevice(allowDisabled = false) {
  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const token = req.get('authorization')?.match(/^Bearer (rbn_[A-Za-z0-9_-]{43})$/)?.[1];
      if (!token) return fail(401, 'Robin Beacon device token required');
      const settings = await getConfig();
      if (!allowDisabled && !settings.beaconEnabled) return fail(403, 'Robin Beacon is disabled');
      const device = await authenticateBeaconToken(token);
      if (!device) return fail(401, 'Device token is invalid or revoked');
      const ip = await getTrustedClientIp(req);
      const allowed = parseList(device.allowedCidrs);
      if (allowed.length && !ipMatchesCidrs(ip, allowed)) return fail(403, 'Your account is not allowed from this IP address');
      res.locals.beaconDevice = device;
      next();
    })().catch((error: unknown) => {
      if (error instanceof BeaconError) res.status(error.status).json({ success: false, error: error.message });
      else next(error);
    });
  };
}

export function beaconObservedIp(value: string): { ip: string; family: 4 | 6 } {
  if (value.includes('%')) return fail(400, 'Scoped IP addresses are not supported');
  let address: ipaddr.IPv4 | ipaddr.IPv6;
  try { address = ipaddr.process(value); }
  catch { return fail(400, 'Could not determine the connected IP address'); }
  if (['loopback', 'linkLocal', 'unspecified', 'multicast', 'broadcast'].includes(address.range())) {
    return fail(400, 'The connected IP address is not a usable client address');
  }
  return { ip: address.toString(), family: address.kind() === 'ipv4' ? 4 : 6 };
}

const enrollmentLimiter = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  keyGenerator: async req => getClientRateKey(req),
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many Beacon authorization attempts' }),
});
const heartbeatLimiter = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (_req, res) => `beacon:${authenticatedDevice(res).id}`,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many Beacon heartbeats' }),
});
const approvalLimiter = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (_req, res) => `beacon-approvals:${authenticatedDevice(res).id}`,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many approval answers' }),
});
const eventsLimiter = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (_req, res) => `beacon-events:${authenticatedDevice(res).id}`,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many Beacon event requests' }),
});

const alertsAvailable = (device: BeaconDevice) => device.adminRole === 'admin';
const BEACON_CAPABILITIES = ['approvals'];

function capabilities(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8 || value.some(item => typeof item !== 'string')) return fail(400, 'Invalid capabilities');
  return [...new Set(value as string[])].filter(item => BEACON_CAPABILITIES.includes(item)).sort();
}

function approvalIds(value: unknown): string[] {
  if (value === undefined || value === '') return [];
  if (typeof value !== 'string') return fail(400, 'Invalid approvals');
  const ids = value.split(',');
  if (ids.length > 10 || ids.some(id => !isUuid(id))) return fail(400, 'Invalid approvals');
  return ids.map(id => id.toLowerCase());
}

function approvalDecision(input: Record<string, unknown>): ApprovalDecision {
  if (input.decision === 'deny' || input.decision === 'report') return { decision: input.decision };
  if (input.decision === 'approve' && Number.isInteger(input.number)
    && (input.number as number) >= APPROVAL_NUMBER_MIN && (input.number as number) <= APPROVAL_NUMBER_MAX) {
    return { decision: 'approve', number: input.number as number };
  }
  return fail(400, 'Invalid approval answer');
}

function waitSeconds(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d{1,2}$/.test(value)) return fail(400, 'Invalid wait');
  return Math.min(Number(value), MAX_EVENT_WAIT_SECONDS);
}

function feedCursor(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return fail(400, 'Invalid alert cursor');
  return Number(value);
}

beaconRoutes.post('/authorize', enrollmentLimiter, route(async (req, res) => {
  const user = sessionUser(req);
  if (!(await getConfig()).beaconEnabled) return fail(403, 'Robin Beacon is disabled');
  const input = bodyRecord(req.body);
  const redirectUri = validateBeaconRedirect(input.redirectUri);
  const challenge = text(input.codeChallenge, 'PKCE challenge', 43);
  const state = text(input.state, 'authorization state', 256);
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail(400, 'Invalid PKCE challenge');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(state)) return fail(400, 'Invalid authorization state');
  const device = metadata(input);
  // While sign-in approval is on, a new device is approved on an existing one (see startEnrollmentApproval).
  const { approvalId } = input;
  if (approvalId !== undefined) {
    if (typeof approvalId !== 'string' || !isUuid(approvalId)) return fail(403, 'The new device was not approved');
  } else {
    let start;
    try {
      start = await startEnrollmentApproval(user, await getTrustedClientIp(req), device.name);
    } catch (error) {
      if (error instanceof ApprovalError) return fail(error.status, error.message);
      throw error;
    }
    if (start.kind === 'refused') return fail(403, start.message);
    if (start.kind === 'pending') {
      res.status(202).json({ success: true, data: { approval: { id: start.id, number: start.number, expiresAt: start.expiresAt } } });
      return;
    }
  }
  const audit = await transactionAudit(req);
  // An approval or allowance is used up together with the code it gives, or not at all.
  const code = await createBeaconAuthorization({ adminId: user.id, adminUid: user.uid, challenge, redirectUri, device }, async client => {
    if (approvalId !== undefined && !await consumeApproval(approvalId, user.id, 'enroll', enrollmentContext(device.name), client)) {
      return fail(403, 'The new device was not approved');
    }
    await endApprovalBypass(user.id, client);
    await audit(client, AuditActions.BEACON_AUTHORIZE, {
      entityType: 'beacon_device', newValues: { name: device.name, platform: device.platform, arch: device.arch },
    });
  });
  const callback = new URL(redirectUri);
  callback.searchParams.set('code', code);
  callback.searchParams.set('state', state);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { redirectTo: callback.toString() } });
}));

// Long-poll for the browser while an existing device approves a new one.
beaconRoutes.get('/authorize/approvals/:id', enrollmentLimiter, route(async (req, res) => {
  const user = sessionUser(req);
  const id = String(req.params.id);
  if (!isUuid(id)) return fail(404, 'Approval request not found');
  const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), MAX_APPROVAL_WAIT_SECONDS);
  const poll = waitForApproval(id, { adminId: user.id, purpose: 'enroll' }, wait * 1000);
  res.on('close', poll.cancel);
  const result = await poll.result;
  if (res.writableEnded || res.destroyed) return;
  if (!result) return fail(404, 'Approval request not found');
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { status: result.status } });
}));

beaconRoutes.post('/token', enrollmentLimiter, route(async (req, res) => {
  if (!(await getConfig()).beaconEnabled) return fail(403, 'Robin Beacon is disabled');
  const input = bodyRecord(req.body);
  const code = text(input.code, 'authorization code', 43);
  const verifier = text(input.verifier, 'PKCE verifier', 128);
  const redirectUri = validateBeaconRedirect(input.redirectUri);
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    return fail(400, 'Invalid authorization code or PKCE verifier');
  }
  const audit = await transactionAudit(req);
  const result = await exchangeBeaconAuthorization({ code, verifier, redirectUri }, (client, { deviceId, adminId }) =>
    audit(client, AuditActions.BEACON_ENROLL, { entityType: 'beacon_device', entityId: deviceId }, adminId));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { token: result.token, deviceId: result.deviceId } });
}));

beaconRoutes.post('/heartbeat', requireDevice(), heartbeatLimiter, route(async (req, res) => {
  const device = authenticatedDevice(res);
  const settings = await getConfig();
  const input = bodyRecord(req.body ?? {});
  const appVersion = input.appVersion === undefined ? undefined : text(input.appVersion, 'app version', 40);
  if (appVersion !== undefined && !/^[A-Za-z0-9.+_-]+$/.test(appVersion)) return fail(400, 'Invalid app version');
  const declared = capabilities(input.capabilities);
  const ip = await getTrustedClientIp(req);
  if (await isTrustedProxy(ip)) {
    return fail(400, 'Client IP resolves to a trusted proxy; check the proxy configuration');
  }
  const observed = beaconObservedIp(ip);
  const audit = await transactionAudit(req);
  // A new address may skip sign-in approval and pass SSH access lists.
  const result = await registerBeaconAddress({
    device, ip: observed.ip, family: observed.family, prefix: observed.family === 4 ? 32 : settings.beaconIpv6Prefix,
    leaseMinutes: settings.beaconLeaseMinutes, appVersion, capabilities: declared,
  }, (client, address) => audit(client, AuditActions.BEACON_ADDRESS_CHANGE, {
    entityType: 'beacon_device', entityId: device.id, newValues: { network: address.network },
  }, device.adminId));
  res.json({
    success: true,
    data: {
      deviceId: device.id, account: { name: device.adminName, email: device.adminEmail },
      ip: observed.ip, ...result.address, leaseMinutes: settings.beaconLeaseMinutes,
      heartbeatSeconds: Math.min(300, Math.floor(settings.beaconLeaseMinutes * 60 / 3)),
      autoUpdate: settings.beaconAutoUpdate, updateBaseUrl: settings.beaconUpdateBaseUrl,
      serverVersion: beaconReleaseVersion(),
      alertsAvailable: alertsAvailable(device),
    },
  });
}));

// Long-poll: waits up to `wait` seconds (at most 25) for new events. `alerts=0`
// leaves out the alert feed; `approvals` lists the approvals the device shows.
beaconRoutes.get('/events', requireDevice(), eventsLimiter, route(async (req, res) => {
  const device = authenticatedDevice(res);
  const after = feedCursor(req.query.alertsAfter);
  const shown = approvalIds(req.query.approvals);
  const poll = pollBeaconEvents({
    id: device.id, adminId: device.adminId,
    alerts: alertsAvailable(device) && req.query.alerts !== '0',
    approvals: device.capabilities.includes('approvals'),
  }, after, shown, waitSeconds(req.query.wait) * 1000);
  res.on('close', poll.cancel);
  const events = await poll.events;
  if (res.writableEnded || res.destroyed) return;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: events });
}));

beaconRoutes.post('/approvals/:id', requireDevice(), approvalLimiter, route(async (req, res) => {
  const device = authenticatedDevice(res);
  const id = String(req.params.id);
  if (!isUuid(id)) return fail(404, 'Approval request not found');
  const decision = approvalDecision(bodyRecord(req.body));
  const entry = (status: string) => ({
    entityType: 'approval_request', entityId: id, newValues: { status, deviceId: device.id },
  });
  // Only an approval needs its audit entry; a refusal counts without one.
  const audit = decision.decision === 'approve' ? await transactionAudit(req) : undefined;
  let status;
  try {
    status = await answerApproval(id, device, decision, audit
      && (client => audit(client, AuditActions.APPROVAL_DECIDE, entry('approved'), device.adminId)));
  } catch (error) {
    if (error instanceof ApprovalError) return fail(error.status, error.message);
    throw error;
  }
  if (status !== 'approved') await logAudit(req, AuditActions.APPROVAL_DECIDE, entry(status), device.adminId);
  res.json({ success: true, data: { status } });
}));

beaconRoutes.get('/status', requireDevice(), route(async (_req, res) => {
  const device = authenticatedDevice(res);
  const [status] = await listBeaconDevices(device.adminId, device.id);
  if (!status || status.revokedAt) return fail(401, 'Device is no longer authorized');
  res.json({ success: true, data: status });
}));

beaconRoutes.delete('/session', requireDevice(true), route(async (req, res) => {
  const device = authenticatedDevice(res);
  await revokeBeaconDevice(device.id, device.adminId);
  await logAudit(req, AuditActions.BEACON_REVOKE, { entityType: 'beacon_device', entityId: device.id }, device.adminId);
  res.json({ success: true, data: null });
}));

beaconProfileRoutes.use(requireAuth);
beaconProfileRoutes.get('/download-info', route(async (req, res) => {
  sessionUser(req);
  const settings = await getConfig();
  res.json({
    success: true,
    data: {
      releaseBaseUrl: settings.beaconUpdateBaseUrl,
      serverVersion: beaconReleaseVersion(),
    },
  });
}));
beaconProfileRoutes.get('/', route(async (req, res) => {
  const user = sessionUser(req);
  res.json({ success: true, data: await listBeaconDevices(user.id) });
}));
beaconProfileRoutes.delete('/:id', route(async (req, res) => {
  const user = sessionUser(req);
  const id = String(req.params.id);
  if (!isUuid(id) || !await revokeBeaconDevice(id, user.id)) return fail(404, 'Beacon device not found');
  await logAudit(req, AuditActions.BEACON_REVOKE, { entityType: 'beacon_device', entityId: id });
  res.json({ success: true, data: null });
}));

beaconAdminRoutes.use(requireAuth);
beaconAdminRoutes.get('/', requireAdmin, route(async (_req, res) => {
  res.json({ success: true, data: await listBeaconDevices() });
}));
beaconAdminRoutes.delete('/:id', requireAdmin, route(async (req, res) => {
  const id = String(req.params.id);
  if (!isUuid(id) || !await revokeBeaconDevice(id)) return fail(404, 'Beacon device not found');
  await logAudit(req, AuditActions.BEACON_REVOKE, { entityType: 'beacon_device', entityId: id });
  res.json({ success: true, data: null });
}));
