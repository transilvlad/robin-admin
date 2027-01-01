/**
 * Spam and ham reports from mail users.
 *
 * Robin's learnspam and learnham bots post each message a user reported here, in place of
 * Rspamd's own controller, when their endpoint is `<admin>/api/rspamd/reports`. The message is
 * kept as a training sample, with who reported it, and Rspamd learns it. Reports then show on
 * the Rspamd training page, where a wrong one can be relabelled or removed.
 *
 * Endpoints (bot auth as for the DMARC, TLSRPT and forensic reports, and always required: a
 * report trains the filter, so turning ingestion authentication off does not open these):
 * - POST /learnspam - A message reported as spam
 * - POST /learnham - A message reported as wrongly marked spam
 *
 * The body is the raw message, sent as message/rfc822 or application/octet-stream: types a web
 * page cannot post across origins unasked. `serviceId` in the query names the Rspamd service
 * when there are several. The answers are those of Rspamd's controller, which the bots already
 * read: 200 learned, 208 already in the corpus. 503 says the Rspamd service has no training
 * directory yet, and 429 that the reporter passed the day's allowance of new samples.
 */

import express, { Router, Request, Response, NextFunction } from 'express';
import { requireIngestionCredential } from '../middleware/security.js';
import { ingestReportedSample, ReportedSampleLimitError, RspamdNotConfiguredError } from '../services/rspamd.js';
import { operationsPolicy } from '../services/operations-settings.js';
import { logger } from '../logger.js';

const router = Router();

/** One header value, trimmed and bounded, or null. */
function headerText(req: Request, name: string, max: number): string | null {
  const value = req.headers[name];
  const text = (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
  return text ? text.slice(0, max) : null;
}

const MESSAGE_TYPES = ['message/rfc822', 'application/octet-stream'];

/** The raw message, bounded like the other report bodies. */
function messageBody(req: Request, res: Response, next: NextFunction): void {
  if (!req.is(MESSAGE_TYPES)) {
    res.status(415).json({ success: false, error: 'Send the message as message/rfc822' });
    return;
  }
  const limit = operationsPolicy().reportingIngestMaxMiB * 1024 * 1024;
  express.raw({ type: MESSAGE_TYPES, limit })(req, res, next);
}

function learnRoute(label: 'spam' | 'ham') {
  return async (req: Request, res: Response) => {
    const content = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (content.byteLength === 0) {
      return res.status(400).json({ success: false, error: 'The reported message is empty' });
    }
    try {
      const result = await ingestReportedSample(label, content, {
        reportedBy: headerText(req, 'x-robin-reporter', 320),
        reportAddress: headerText(req, 'x-robin-report-address', 320) ?? 'unknown',
      }, typeof req.query.serviceId === 'string' ? req.query.serviceId : undefined);
      const data = { id: result.sample?.id ?? null, outcome: result.outcome };
      if (result.conflict) {
        logger.warn(`A sample kept as ${result.sample?.label} was reported as ${label}; its label is unchanged`, { id: data.id });
      }
      if (result.outcome === 'failed') {
        logger.warn(`Reported ${label} sample kept but not learned`, { id: data.id, error: result.error });
        return res.status(502).json({ success: false, error: 'Rspamd did not learn the message', data });
      }
      logger.info(`Reported ${label} sample ${result.outcome}`, { id: data.id });
      return res.status(result.outcome === 'known' ? 208 : 200).json({ success: true, data });
    } catch (error) {
      if (error instanceof RspamdNotConfiguredError) {
        // Nothing is wrong with the report: the service is not set up to take it yet.
        logger.warn(`Reported ${label} sample not kept`, { error: error.message });
        return res.status(503).json({ success: false, error: error.message });
      }
      if (error instanceof ReportedSampleLimitError) {
        logger.warn(`Reported ${label} sample not kept`, { error: error.message });
        return res.status(429).json({ success: false, error: 'Too many messages reported today' });
      }
      logger.error(`Failed to keep a reported ${label} sample`, { error: (error as Error).message });
      return res.status(500).json({ success: false, error: 'Failed to keep the reported message' });
    }
  };
}

router.post('/learnspam', requireIngestionCredential, messageBody, learnRoute('spam'));
router.post('/learnham', requireIngestionCredential, messageBody, learnRoute('ham'));

export default router;
