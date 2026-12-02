import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { clientErrorBody, createClientErrorsRouter } from './client-errors.js';
import { csrfProtection } from '../middleware/security.js';
import { logger } from '../logger.js';

vi.mock('../db/queries/config.js', () => ({ getConfig: vi.fn(async () => ({ csrfProtectionEnabled: true })) }));

describe('local frontend error endpoint', () => {
  let server: Server;
  let url: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    const app = express();
    app.use('/api/client-errors', clientErrorBody);
    app.use((req, _res, next) => {
      if (req.headers['x-test-user']) req.session = { admin: { id: Number(req.headers['x-test-user']), uid: 'u',
        name: 'Viewer', email: 'viewer@example.test', role: 'viewer' }, csrfToken: 'test-csrf' } as typeof req.session;
      next();
    });
    app.use(csrfProtection);
    app.use('/api/client-errors', createClientErrorsRouter());
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/client-errors`;
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const headers = { 'content-type': 'application/json', 'x-test-user': '1', 'x-csrf-token': 'test-csrf' };
  const body = JSON.stringify({ message: 'Cannot read property token=private-token', errorName: 'TypeError',
    route: '/admin/fleet?secret=private-query', buildId: 'build-123', stack: '    at Page (/assets/page.js:1:2)',
    headers: { authorization: 'private-header' }, body: 'private-body' });

  it('accepts a viewer crash and logs only sanitized fields', async () => {
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(204);
    expect(logger.error).toHaveBeenCalledWith('Frontend crash', expect.objectContaining({ event: 'frontend_crash',
      reportId: expect.any(String), route: '/admin/fleet', buildId: 'build-123', stack: '    at Page (/assets/page.js:1:2)' }));
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('private');
  });

  it('rejects unauthenticated callers and missing or incorrect CSRF tokens without logging reports', async () => {
    expect((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { ...headers, 'x-csrf-token': 'wrong' }, body })).status).toBe(403);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('rejects oversized, non-JSON, compressed and invalid reports', async () => {
    expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ message: 'x'.repeat(17000) }) })).status).toBe(413);
    expect((await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: 'message=oops' })).status).toBe(415);
    expect((await fetch(url, { method: 'POST', headers: { ...headers, 'content-encoding': 'gzip' }, body })).status).toBe(415);
    expect((await fetch(url, { method: 'POST', headers, body: '{}' })).status).toBe(400);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('caps reports per account and across accounts without bypassing the cap for loopback', async () => {
    for (let i = 0; i < 6; i++) expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(204);
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(429);
    for (let i = 0; i < 24; i++) expect((await fetch(url, { method: 'POST', headers: { ...headers, 'x-test-user': String(i + 2) }, body })).status).toBe(204);
    expect((await fetch(url, { method: 'POST', headers: { ...headers, 'x-test-user': '100' }, body })).status).toBe(429);
    expect(logger.error).toHaveBeenCalledTimes(30);
  });
});
