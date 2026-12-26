/**
 * Sign-in approvals for apps with an API key: the app asks a Robin Admin user
 * to approve a sign-in in Robin Beacon, then waits for the answer.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import ipaddr from 'ipaddr.js';
import { validate as isUuid } from 'uuid';
import { ApprovalError } from '../db/queries/approvals.js';
import { requireAuth } from '../middleware/auth.js';
import { AuditActions, logAudit, transactionAudit } from '../middleware/audit.js';
import { MAX_APPROVAL_WAIT_SECONDS, requestApproval, waitForApproval } from '../services/approvals.js';

export const approvalRoutes = Router();

function fail(status: number, message: string): never {
  throw new ApprovalError(status, message);
}

function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res).catch((error: unknown) => {
      if (error instanceof ApprovalError) res.status(error.status).json({ success: false, error: error.message });
      else next(error);
    });
  };
}

// Wildcard scopes don't include approvals: prompting users is never implied.
function approvalKey(req: Request) {
  const key = req.apiKey;
  if (!key?.scopes.includes('approvals:request')) return fail(403, 'API key scope required: approvals:request');
  return { id: key.id, name: key.name, skipKnownAddress: key.approvalSkipKnownAddress, users: key.approvalUsers };
}

const limiter = rateLimit({
  windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => `approvals:${req.apiKey?.id ?? 'none'}`,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many approval requests' }),
});

function field(value: unknown, name: string, maximum: number, required: boolean): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    return fail(400, `Invalid ${name}`);
  }
  return value.trim();
}

function clientIp(value: unknown): string {
  const text = field(value, 'IP address', 45, true);
  try { return ipaddr.process(text).toString(); }
  catch { return fail(400, 'Invalid IP address'); }
}

approvalRoutes.use(requireAuth, limiter);

approvalRoutes.post('/', route(async (req, res) => {
  const key = approvalKey(req);
  const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
  const ip = clientIp(body.ip);
  const entry = (request: { id: string; adminId: number }, status: string) => ({
    entityType: 'approval_request', entityId: request.id, newValues: { adminId: request.adminId, ip, status },
  });
  // A request approved at once gives access, so it needs its audit entry; one that waits does not.
  const audit = key.skipKnownAddress ? await transactionAudit(req) : undefined;
  const request = await requestApproval({
    key, purpose: 'app', appName: key.name,
    user: field(body.user, 'user', 255, true),
    ip,
    context: field(body.context, 'context', 120, false),
  }, audit && ((client, approved) => audit(client, AuditActions.APPROVAL_REQUEST, entry(approved, 'approved'))));
  if (request.status !== 'approved') await logAudit(req, AuditActions.APPROVAL_REQUEST, entry(request, request.status));
  res.status(201).json({
    success: true,
    data: { id: request.id, status: request.status, number: request.number, expiresAt: request.expiresAt },
  });
}));

// Long-poll: waits up to `wait` seconds (at most 25) while the request is pending.
approvalRoutes.get('/:id', route(async (req, res) => {
  const key = approvalKey(req);
  const id = String(req.params.id);
  const wait = req.query.wait === undefined ? 0 : Number(req.query.wait);
  if (!Number.isInteger(wait) || wait < 0) return fail(400, 'Invalid wait');
  if (!isUuid(id)) return fail(404, 'Approval request not found');
  const poll = waitForApproval(id, { keyId: key.id }, Math.min(wait, MAX_APPROVAL_WAIT_SECONDS) * 1000);
  res.on('close', poll.cancel);
  const result = await poll.result;
  if (res.writableEnded || res.destroyed) return;
  if (!result) return fail(404, 'Approval request not found');
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { id, ...result } });
}));
