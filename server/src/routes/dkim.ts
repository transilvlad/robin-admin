/**
 * The signing-key API Robin reads its active DKIM key from when no fleet agent
 * delivers keys to it. Machine-only: it answers an API key holding the
 * dkim:read-key scope (or `*`), never a browser session. The PEM is never
 * logged or audited.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { getActiveDkimSigningKeyForDomain } from '../db/queries/rspamd.js';
import { decryptStoredSecret } from '../db/queries/secret-crypto.js';
import { hasApiKeyScope } from '../middleware/security.js';
import { AuditActions, logAudit } from '../middleware/audit.js';
import { isPlainDomainName } from '../services/rspamd-dkim-delivery.js';
import { DKIM_KEY_READER_SCOPE } from '../services/dkim-key-reader-bootstrap.js';
import { logger } from '../logger.js';

const router = Router();

function requireKeyReader(req: Request, res: Response, next: NextFunction): void {
  if (!req.apiKey) {
    res.status(401).json({ success: false, error: req.apiKeyAuthError ?? 'Reading a DKIM signing key requires an API key' });
    return;
  }
  if (!hasApiKeyScope(req, DKIM_KEY_READER_SCOPE)) {
    res.status(403).json({ success: false, error: `API key scope required: ${DKIM_KEY_READER_SCOPE}` });
    return;
  }
  next();
}

// Robin asks for each message it signs, so each reader's reads of one key are
// audited once an hour rather than every time.
const AUDIT_INTERVAL_MS = 60 * 60 * 1000;
const lastAudited = new Map<string, number>();

function shouldAudit(apiKeyId: number, domain: string, selector: string, now = Date.now()): boolean {
  const key = `${apiKeyId}:${domain}:${selector}`;
  const last = lastAudited.get(key);
  if (last !== undefined && now - last < AUDIT_INTERVAL_MS) return false;
  if (lastAudited.size > 10_000) {
    for (const [entry, at] of lastAudited) {
      if (now - at >= AUDIT_INTERVAL_MS) lastAudited.delete(entry);
    }
  }
  lastAudited.set(key, now);
  return true;
}

/** Forget audited reads; for tests. */
export function resetDkimKeyReadAudit(): void {
  lastAudited.clear();
}

router.use((_req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/signing-key', requireKeyReader, async (req: Request, res: Response) => {
  const raw = typeof req.query.domain === 'string' ? req.query.domain.trim().toLowerCase() : '';
  if (!isPlainDomainName(raw)) {
    res.status(400).json({ success: false, error: 'domain must be a domain name' });
    return;
  }
  const key = await getActiveDkimSigningKeyForDomain(raw);
  if (!key) {
    res.status(404).json({ success: false, error: 'No active DKIM key for this domain' });
    return;
  }
  if (!key.privateKeyEnc) {
    res.status(404).json({ success: false, error: 'The active DKIM key for this domain is not held by Robin Admin' });
    return;
  }
  let pem: string;
  try {
    pem = decryptStoredSecret(key.privateKeyEnc);
  } catch (error) {
    logger.error('DKIM key could not be decrypted for the signing-key API', {
      domain: key.domain,
      selector: key.selector,
      error: (error as Error).message,
    });
    res.status(500).json({ success: false, error: 'The DKIM key could not be read' });
    return;
  }
  if (shouldAudit(req.apiKey!.id, key.domain, key.selector)) {
    await logAudit(req, AuditActions.DKIM_SIGNING_KEY_READ, {
      entityType: 'rspamd_dkim_selector',
      entityId: key.selector,
      newValues: { domain: key.domain, signDomain: key.signDomain, selector: key.selector, apiKeyId: req.apiKey!.id },
    });
  }
  res.json({ domain: key.signDomain, selector: key.selector, pem });
});

export default router;
