/**
 * Scoped API key management for automations.
 */

import { Router, Request, Response } from 'express';
import { adminUidsByEmail, createApiKey, deleteApiKey, listApiKeys, revokeApiKey } from '../db/queries/security.js';
import { getConfig } from '../db/queries/config.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/rbac.js';
import { logAudit, transactionAudit, AuditActions } from '../middleware/audit.js';
import { cidrsWithin, hasApiKeyScope, parseList } from '../middleware/security.js';
import { logger } from '../logger.js';
import type { AdminRole } from '../types/index.js';
import { routeParam } from './params.js';

const router = Router();

const VALID_ROLES: AdminRole[] = ['viewer', 'editor', 'admin'];
const VALID_SCOPES = new Set([
  '*',
  'admin:*',
  'users:read',
  'users:write',
  'aliases:read',
  'aliases:write',
  'queue:read',
  'queue:write',
  'mail:send',
  'fleet:read',
  'fleet:write',
  'metrics:read',
  'reporting:read',
  'reporting:write',
  'reports:read',
  'reports:ingest',
  'telemetry:read',
  'telemetry:write',
  'telemetry:manage',
  'logs:read',
  'logs:write',
  'logs:manage',
  'security:read',
  'security:manage',
  'rspamd:read',
  'rspamd:write',
  'rspamd:scan',
  'audit:read',
  // Reads the active DKIM signing key (GET /api/dkim/signing-key) and nothing else.
  'dkim:read-key',
  'module-alerts:publish',
  'approvals:request',
  'api:read',
  'api:write',
]);

// No wildcard covers these; their routes ask for the scope by name.
const NAMED_ONLY_SCOPES = new Set(['approvals:request', 'module-alerts:publish']);

/** What the key making the request asks for beyond its own rights, or null. */
function beyondOwnRights(
  req: Request,
  wanted: { scopes: string[]; allowedCidrs: string[]; approvalSkipKnownAddress: boolean; approvalUsers: string[] },
): string | null {
  const own = req.apiKey;
  if (!own) return null;
  const scopes = wanted.scopes.filter((scope) => (
    NAMED_ONLY_SCOPES.has(scope) ? !own.scopes.includes(scope) : !hasApiKeyScope(req, scope)
  ));
  if (scopes.length > 0) return `scopes it does not have: ${scopes.join(', ')}`;
  if (own.allowedCidrs.length > 0 && (wanted.allowedCidrs.length === 0 || !cidrsWithin(wanted.allowedCidrs, own.allowedCidrs))) {
    return 'addresses outside its own allowed CIDRs';
  }
  if (wanted.approvalSkipKnownAddress && !own.approvalSkipKnownAddress) return 'approvals without asking at a known address';
  if (wanted.scopes.includes('approvals:request') && own.approvalUsers.length > 0
    && (wanted.approvalUsers.length === 0 || !wanted.approvalUsers.every((uid) => own.approvalUsers.includes(uid)))) {
    return 'approvals from users outside its own list';
  }
  return null;
}

router.use(requireAuth);
router.use(requireAdmin);

router.get('/', async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await listApiKeys() });
  } catch (error) {
    logger.error('Failed to list API keys', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to list API keys' });
  }
});

router.post('/', async (req: Request, res: Response) => {
  try {
    const { name, role, scopes, allowedCidrs, expiresAt, approvalSkipKnownAddress, approvalUsers } = req.body;
    if (!name || typeof name !== 'string') {
      res.status(400).json({ success: false, error: 'API key name is required' });
      return;
    }
    if (!VALID_ROLES.includes(role)) {
      res.status(400).json({ success: false, error: 'Invalid API key role' });
      return;
    }

    const requestedScopes = Array.isArray(scopes) ? scopes : [];
    if (requestedScopes.length === 0 || requestedScopes.some((scope) => typeof scope !== 'string' || !VALID_SCOPES.has(scope))) {
      res.status(400).json({ success: false, error: 'One or more API key scopes are invalid' });
      return;
    }

    const approvals = requestedScopes.includes('approvals:request');
    if (approvalSkipKnownAddress !== undefined && typeof approvalSkipKnownAddress !== 'boolean') {
      res.status(400).json({ success: false, error: 'Invalid approval setting' });
      return;
    }
    const userEmails = approvalUsers === undefined ? [] : approvalUsers;
    if (!Array.isArray(userEmails) || userEmails.length > 100 || userEmails.some((email) => typeof email !== 'string')) {
      res.status(400).json({ success: false, error: 'Invalid approval users' });
      return;
    }
    if (!approvals && (approvalSkipKnownAddress || userEmails.length)) {
      res.status(400).json({ success: false, error: 'Approval settings need the approvals:request scope' });
      return;
    }
    const users = userEmails.length ? await adminUidsByEmail(userEmails.map((email: string) => email.trim().toLowerCase())) : [];
    const missing = userEmails.filter((email: string) => !users.some((user) => user.email === email.trim().toLowerCase()));
    if (missing.length) {
      res.status(400).json({ success: false, error: `Unknown users: ${missing.join(', ')}` });
      return;
    }

    const cidrs = parseList(allowedCidrs);
    const beyond = beyondOwnRights(req, {
      scopes: requestedScopes,
      allowedCidrs: cidrs,
      approvalSkipKnownAddress: approvals && approvalSkipKnownAddress === true,
      approvalUsers: users.map((user) => user.uid),
    });
    if (beyond) {
      res.status(403).json({ success: false, error: `An API key cannot create a key with ${beyond}` });
      return;
    }

    const cfg = await getConfig();
    const maxLifetimeMs = cfg.apiKeyMaxLifetimeDays * 24 * 60 * 60 * 1000;
    let expiry: Date;
    if (expiresAt) {
      expiry = new Date(expiresAt);
      if (Number.isNaN(expiry.getTime())) {
        res.status(400).json({ success: false, error: 'Invalid expiration date' });
        return;
      }
      const maxExpiry = Date.now() + maxLifetimeMs;
      if (expiry.getTime() > maxExpiry) {
        res.status(400).json({
          success: false,
          error: `API key expiration cannot exceed ${cfg.apiKeyMaxLifetimeDays} days`,
        });
        return;
      }
    } else {
      // No expiry supplied: default to the configured maximum lifetime rather than
      // creating a key that never expires (SEC-13).
      expiry = new Date(Date.now() + maxLifetimeMs);
    }

    const audit = await transactionAudit(req);
    const result = await createApiKey({
      name: name.trim(),
      role,
      scopes: requestedScopes,
      allowedCidrs: cidrs,
      // A key made with a key belongs to the same administrator, and ends with them.
      createdBy: req.apiKey ? req.apiKey.createdBy : req.session.admin?.id ?? null,
      expiresAt: expiry,
      approvalSkipKnownAddress: approvals && approvalSkipKnownAddress === true,
      approvalUsers: users.map((user) => user.uid),
    }, (client, key) => audit(client, AuditActions.API_KEY_CREATE, {
      entityType: 'api-key',
      entityId: String(key.id),
      newValues: {
        name: key.name, role: key.role, scopes: key.scopes,
        ...(approvals && { approvalSkipKnownAddress: key.approvalSkipKnownAddress, approvalUsers: key.approvalUsers }),
      },
    }));

    res.status(201).json({
      success: true,
      data: {
        ...result.key,
        plainText: result.plainText,
      },
    });
  } catch (error) {
    logger.error('Failed to create API key', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to create API key' });
  }
});

router.post('/:id/revoke', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid API key ID' });
      return;
    }
    const revoked = await revokeApiKey(id);
    if (!revoked) {
      res.status(404).json({ success: false, error: 'API key not found or already revoked' });
      return;
    }
    await logAudit(req, AuditActions.API_KEY_REVOKE, {
      entityType: 'api-key',
      entityId: String(id),
    });
    res.json({ success: true, message: 'API key revoked' });
  } catch (error) {
    logger.error('Failed to revoke API key', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to revoke API key' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (Number.isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid API key ID' });
      return;
    }
    const deleted = await deleteApiKey(id);
    if (!deleted) {
      res.status(404).json({ success: false, error: 'API key not found' });
      return;
    }
    await logAudit(req, AuditActions.API_KEY_DELETE, {
      entityType: 'api-key',
      entityId: String(id),
    });
    res.json({ success: true, message: 'API key deleted' });
  } catch (error) {
    logger.error('Failed to delete API key', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to delete API key' });
  }
});

export default router;
