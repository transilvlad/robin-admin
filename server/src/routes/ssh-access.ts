import { Router, type Request, type Response, type NextFunction } from 'express';
import type { PoolClient } from 'pg';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/rbac.js';
import { AuditActions, logAudit, transactionAudit } from '../middleware/audit.js';
import { getTrustedClientIp } from '../middleware/security.js';
import { getFleetAgentById } from '../db/queries/fleet-agents.js';
import {
  admitOwnAddress, createSshAccessGrants, DEFAULT_SELF_GRANT_MINUTES, deleteSshAccessGrant, getSshGateState,
  listSshAccessGrants, parseGrantInput, refusedLogins, sshAccessEntries, SshAccessError, type SshAccessGrant,
} from '../services/ssh-access.js';
import { beaconObservedIp } from './beacon.js';
import { BeaconError } from '../db/queries/beacon.js';
import { routeParam } from './params.js';

export const sshAccessRoutes = Router();
export const sshAccessProfileRoutes = Router();

function handle(action: (req: Request) => Promise<unknown>, status = 200) {
  return (req: Request, res: Response, next: NextFunction) => {
    action(req).then(data => res.status(status).json({ success: true, data })).catch((error: unknown) => {
      if (error instanceof SshAccessError || error instanceof BeaconError) {
        res.status(error.status).json({ success: false, error: error.message });
      } else {
        next(error);
      }
    });
  };
}

function auditValues(grant: SshAccessGrant) {
  return {
    adminId: grant.adminId, network: grant.network, ownerAdminId: grant.ownerAdminId, agentId: grant.agentId,
    hostLabels: grant.hostLabels, reason: grant.reason, expiresAt: grant.expiresAt,
  };
}

async function auditGrant(req: Request) {
  const audit = await transactionAudit(req);
  return (client: PoolClient, grant: SshAccessGrant) => audit(client, AuditActions.SSH_ACCESS_GRANT, {
    entityType: 'ssh_access_grant', entityId: grant.id, newValues: auditValues(grant),
  });
}

function sessionAdminId(req: Request): number {
  if (req.apiKey || !req.session?.admin) throw new SshAccessError(401, 'Browser sign-in required');
  return req.session.admin.id;
}

// Managing grants and reading who a host admits exposes operators' addresses: administrators only.
sshAccessRoutes.use(requireAuth, requireAdmin);

sshAccessRoutes.get('/grants', handle(async req => listSshAccessGrants({
  agentId: typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId.slice(0, 64) : undefined,
})));

sshAccessRoutes.post('/grants', handle(async req => {
  const createdBy = req.session?.admin?.id ?? req.apiKey?.createdBy ?? null;
  return createSshAccessGrants(parseGrantInput(req.body), createdBy, await auditGrant(req));
}, 201));

sshAccessRoutes.delete('/grants/:id', handle(async req => {
  const grant = await deleteSshAccessGrant(routeParam(req, 'id'));
  await logAudit(req, AuditActions.SSH_ACCESS_REVOKE, { entityType: 'ssh_access_grant', entityId: grant.id, oldValues: auditValues(grant) });
  return null;
}));

sshAccessRoutes.get('/hosts/:agentId', handle(async req => {
  const agentId = routeParam(req, 'agentId');
  if (!await getFleetAgentById(agentId)) throw new SshAccessError(404, 'Host not found');
  const [gate, entries, refused] = await Promise.all([getSshGateState(agentId), sshAccessEntries(agentId), refusedLogins(agentId)]);
  return { gate, entries, refusedLogins: refused };
}));

sshAccessProfileRoutes.use(requireAuth);

sshAccessProfileRoutes.get('/', handle(async req => {
  const adminId = sessionAdminId(req);
  const [grants, ownAddresses] = await Promise.all([
    listSshAccessGrants({ adminId }),
    listSshAccessGrants({ ownerAdminId: adminId }),
  ]);
  let currentAddress: string | null = null;
  try {
    currentAddress = beaconObservedIp(await getTrustedClientIp(req)).ip;
  } catch {
    // Not a usable client address; the page then omits it.
  }
  return { grants, ownAddresses, currentAddress };
}));

sshAccessProfileRoutes.post('/own-addresses', handle(async req => {
  const adminId = sessionAdminId(req);
  const { ip } = beaconObservedIp(await getTrustedClientIp(req));
  const minutes = req.body?.minutes === undefined ? DEFAULT_SELF_GRANT_MINUTES : Number(req.body.minutes);
  return admitOwnAddress(adminId, ip, minutes, await auditGrant(req));
}, 201));

sshAccessProfileRoutes.delete('/own-addresses/:id', handle(async req => {
  const grant = await deleteSshAccessGrant(routeParam(req, 'id'), sessionAdminId(req));
  await logAudit(req, AuditActions.SSH_ACCESS_REVOKE, { entityType: 'ssh_access_grant', entityId: grant.id, oldValues: auditValues(grant) });
  return null;
}));
