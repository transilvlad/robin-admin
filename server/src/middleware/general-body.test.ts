import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fleetAgentCredentialMatches } from '../db/queries/fleet-agents.js';
import { generalRequestBody, hostSecurityBody } from './general-body.js';

vi.mock('../db/queries/fleet-agents.js', () => ({
  fleetAgentCredentialMatches: vi.fn(async (agentId: string, token: string) => agentId === 'agent-1' && token === 'agent-credential'),
}));

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => {
    if (req.get('x-test-signed-in')) Object.assign(req, { session: { admin: { id: 1 } } });
    if (req.get('authorization') === 'Bearer test') Object.assign(req, { apiKey: { id: 1 } });
    next();
  });
  app.use('/api/fleet/agent/host-security', hostSecurityBody);
  app.use(generalRequestBody('3mb'));
  app.use((req, res) => { res.json({ parsed: typeof req.body?.text === 'string' }); });
  app.use((error: { status?: number }, _req: Request, res: Response, _next: NextFunction) => { res.sendStatus(error.status ?? 500); });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

const post = (path: string, bytes: number, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text: 'x'.repeat(bytes) }),
});
const TWO_MB = 2 * 1024 * 1024;

const agent = { 'x-robin-agent-id': 'agent-1', authorization: 'Bearer agent-credential' };

it('takes a large body only from a signed-in, API-key or agent caller', async () => {
  expect((await post('/api/users', TWO_MB)).status).toBe(413);
  expect((await post('/api/users', 1000)).status).toBe(200);
  expect((await post('/api/users', TWO_MB, { 'x-test-signed-in': '1' })).status).toBe(200);
  expect((await post('/api/users', TWO_MB, { authorization: 'Bearer test' })).status).toBe(200);
  expect((await post('/api/fleet/agent/metrics', TWO_MB, agent)).status).toBe(200);
  expect((await post('/api/users', 2 * TWO_MB, { 'x-test-signed-in': '1' })).status).toBe(413);
});

it.each(['/api/fleet/agent/metrics', '/api/fleet/agent/host-security'])('parses a large body on %s only for an enrolled agent', async (path) => {
  expect((await post(path, TWO_MB, agent)).status).toBe(200);
  expect((await post(path, 4 * TWO_MB, agent)).status).toBe(413);
  for (const headers of [{}, { ...agent, authorization: 'Bearer wrong' }, { ...agent, 'x-robin-agent-id': 'agent-2' }, { authorization: agent.authorization }]) {
    expect((await post(path, TWO_MB, headers)).status).toBe(413);
  }
  // A body without a declared length is held to the same limit.
  const chunked = (headers: Record<string, string>) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, duplex: 'half',
    body: new Blob([JSON.stringify({ text: 'x'.repeat(TWO_MB) })]).stream(),
  } as RequestInit);
  expect((await chunked(agent)).status).toBe(200);
  expect((await chunked({})).status).toBe(413);
  // The route itself answers a small one, so it needs no lookup here.
  vi.mocked(fleetAgentCredentialMatches).mockClear();
  expect((await post(path, 1000)).status).toBe(200);
  expect(fleetAgentCredentialMatches).not.toHaveBeenCalled();
});

it('unpacks no more than 1 MB for an unknown agent, however small the compressed body', async () => {
  const body = gzipSync(JSON.stringify({ text: 'x'.repeat(TWO_MB) }));
  const send = (headers: Record<string, string>) => fetch(`${base}/api/fleet/agent/logs`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', ...headers }, body,
  });
  expect((await send({})).status).toBe(413);
  expect((await send(agent)).status).toBe(200);
});

it('leaves the routes with their own parser alone', async () => {
  for (const path of ['/api/modules/robin-qa/runs', '/API/Modules/robin-qa/runs', '/api/logs/ingest', '/api/logs/sentry']) {
    expect(await (await post(path, 10)).json()).toEqual({ parsed: false });
  }
});
