import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import rspamdReportRoutes from './rspamd-reports.js';
import { ingestReportedSample } from '../services/rspamd.js';
import { logger } from '../logger.js';

vi.mock('../middleware/security.js', () => ({
  requireIngestionAuth: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers['x-robin-admin-ingest-secret'] === 'right') { next(); return; }
    res.status(401).json({ success: false, error: 'Report ingestion authentication required' });
  },
}));
vi.mock('../services/rspamd.js', () => ({ ingestReportedSample: vi.fn() }));
vi.mock('../services/operations-settings.js', () => ({ operationsPolicy: () => ({ reportingIngestMaxMiB: 1 }) }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe('spam and ham reports from Robin', () => {
  let server: Server;
  let url: string;
  const ingest = vi.mocked(ingestReportedSample);
  const message = 'From: seller@spam.example.net\r\nSubject: Offer\r\n\r\nBuy now.\r\n';
  const headers = {
    'content-type': 'message/rfc822',
    'x-robin-admin-ingest-secret': 'right',
    'x-robin-reporter': 'pepper@example.com',
    'x-robin-report-address': 'reportSpam@example.com',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const app = express();
    app.use('/api/rspamd/reports', rspamdReportRoutes);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/rspamd/reports`;
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  it('keeps a reported message with its label and who reported it', async () => {
    ingest.mockResolvedValue({ outcome: 'learned', sample: { id: 7 } as never });

    const spam = await fetch(`${url}/learnspam`, { method: 'POST', headers, body: message });
    expect(spam.status).toBe(200);
    expect(await spam.json()).toEqual({ success: true, data: { id: 7, outcome: 'learned' } });
    expect(ingest).toHaveBeenLastCalledWith('spam', Buffer.from(message),
      { reportedBy: 'pepper@example.com', reportAddress: 'reportSpam@example.com' }, undefined);

    await fetch(`${url}/learnham?serviceId=rspamd-2`, { method: 'POST', headers, body: message });
    expect(ingest.mock.lastCall?.[0]).toBe('ham');
    expect(ingest.mock.lastCall?.[3]).toBe('rspamd-2');
  });

  it('takes only the content types a web page cannot post across origins unasked', async () => {
    ingest.mockResolvedValue({ outcome: 'learned', sample: { id: 7 } as never });
    const post = (type: string) => fetch(`${url}/learnspam`, { method: 'POST', headers: { ...headers, 'content-type': type }, body: message });

    expect((await post('application/octet-stream')).status).toBe(200);
    expect((await post('text/plain')).status).toBe(415);
    expect((await post('application/x-www-form-urlencoded')).status).toBe(415);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it('logs a report that disagrees with the label a sample is kept under', async () => {
    ingest.mockResolvedValue({ outcome: 'known', sample: { id: 7, label: 'spam' } as never, conflict: true });
    expect((await fetch(`${url}/learnham`, { method: 'POST', headers, body: message })).status).toBe(208);
    expect(logger.warn).toHaveBeenCalledWith('A sample kept as spam was reported as ham; its label is unchanged', { id: 7 });
  });

  it('answers as Rspamd does for a message already in the corpus', async () => {
    ingest.mockResolvedValue({ outcome: 'known', sample: { id: 7 } as never });
    expect((await fetch(`${url}/learnspam`, { method: 'POST', headers, body: message })).status).toBe(208);
  });

  it('reports a message Rspamd did not learn as a failure, though it is kept', async () => {
    ingest.mockResolvedValue({ outcome: 'failed', sample: { id: 9 } as never, error: 'controller down' });
    const response = await fetch(`${url}/learnspam`, { method: 'POST', headers, body: message });
    expect(response.status).toBe(502);
    // The controller's own words stay in the log.
    expect(await response.json()).toEqual({ success: false, error: 'Rspamd did not learn the message',
      data: { id: 9, outcome: 'failed' } });
  });

  it('records a sender who was not signed in as no reporter', async () => {
    ingest.mockResolvedValue({ outcome: 'learned', sample: { id: 8 } as never });
    const { 'x-robin-reporter': _reporter, ...anonymous } = headers;
    await fetch(`${url}/learnspam`, { method: 'POST', headers: anonymous, body: message });
    expect(ingest.mock.lastCall?.[2]).toEqual({ reportedBy: null, reportAddress: 'reportSpam@example.com' });
  });

  it('refuses callers without ingestion authentication, empty bodies and oversized messages', async () => {
    const { 'x-robin-admin-ingest-secret': _secret, ...unsigned } = headers;
    expect((await fetch(`${url}/learnspam`, { method: 'POST', headers: unsigned, body: message })).status).toBe(401);
    expect((await fetch(`${url}/learnspam`, { method: 'POST', headers })).status).toBe(400);
    expect((await fetch(`${url}/learnspam`, { method: 'POST', headers, body: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('answers a failure to store the message without its details', async () => {
    ingest.mockRejectedValue(new Error('Rspamd training directory is not configured'));
    const response = await fetch(`${url}/learnham`, { method: 'POST', headers, body: message });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: 'Failed to keep the reported message' });
  });
});
