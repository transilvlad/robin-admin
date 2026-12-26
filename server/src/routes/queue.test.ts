import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import router from './queue.js';
import * as robinApi from '../services/robin-api.js';
import { logAudit } from '../middleware/audit.js';
import { getEnabledFleetServices, type FleetService } from '../db/queries/fleet-services.js';
import { clearQueueNodeCache, NODE_LIST_FRESH_MS } from '../services/queue-nodes.js';
import { getLatestRobinQueueRows } from '../services/metrics-poller.js';

vi.mock('../middleware/auth.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../middleware/rbac.js', () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireEditor: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireViewer: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('../middleware/audit.js', () => ({
  AuditActions: new Proxy({}, { get: (_target, name) => String(name) }),
  logAudit: vi.fn(),
}));

vi.mock('../services/robin-api.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/robin-api.js')>(),
  retryQueueItem: vi.fn(),
  retryQueueItems: vi.fn(),
  deleteQueueItem: vi.fn(),
  deleteQueueItems: vi.fn(),
  bounceQueueItems: vi.fn(),
  listQueue: vi.fn(),
  getQueueInfo: vi.fn(),
  adoptQueue: vi.fn(),
}));

vi.mock('../db/queries/fleet-services.js', () => ({
  getEnabledFleetServices: vi.fn(),
}));

vi.mock('../services/metrics-poller.js', () => ({
  getLatestRobinQueueRows: vi.fn(),
}));

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/queue', router);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/queue`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

beforeEach(() => {
  vi.clearAllMocks();
  clearQueueNodeCache();
  vi.mocked(getLatestRobinQueueRows).mockResolvedValue([]);
});

const robinServices = [
  { serviceId: 'robin-east', name: 'Robin east' },
  { serviceId: 'robin-west', name: 'Robin west' },
] as FleetService[];

function info(nodeId: string | null, queueId?: string): robinApi.RobinQueueInfo {
  return {
    nodeId, ...(queueId ? { queueId } : {}), backend: 'PostgreSQL', claimTimeoutSeconds: 300,
    counts: { ready: 4, claimed: 1, dead: 2, active: 5 },
    oldestReadyAtEpochSeconds: null, oldestClaimedUntilEpochSeconds: null,
  };
}

// Robins answer without a queue ID unless given one, as Robins did before queue IDs.
function nodes(byService: Record<string, string | Error>, queues: Record<string, string> = {}) {
  vi.mocked(getEnabledFleetServices).mockResolvedValue(robinServices);
  vi.mocked(robinApi.getQueueInfo).mockImplementation(async (serviceId) => {
    const node = byService[serviceId ?? 'default'];
    if (node instanceof Error) throw node;
    return info(node ?? null, queues[serviceId ?? 'default']);
  });
}

function bounced(count: number, otherNode: Record<string, string> = {}, notReady: string[] = []) {
  return { status: 'OK', bouncedCount: count, notReady, notNotified: [], otherNode, queueSize: 0 };
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('queue routes', () => {
  it.each([
    ['retry', robinApi.retryQueueItems, robinApi.retryQueueItem],
    ['delete', robinApi.deleteQueueItems, robinApi.deleteQueueItem],
  ] as const)('routes /bulk/%s to the bulk action, not the single-item one', async (action, bulk, single) => {
    vi.mocked(bulk).mockResolvedValueOnce({ success: true });

    const response = await post(`/bulk/${action}?serviceId=robin-east`, { uids: ['a', 'b'] });

    expect(response.status).toBe(200);
    expect(bulk).toHaveBeenCalledWith(['a', 'b'], 'robin-east');
    expect(single).not.toHaveBeenCalled();
  });

  it('bounces through the chosen service', async () => {
    vi.mocked(robinApi.bounceQueueItems).mockResolvedValueOnce(bounced(2));

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b'] });

    expect(response.status).toBe(200);
    expect(robinApi.bounceQueueItems).toHaveBeenCalledWith(['a', 'b'], 'robin-east', expect.any(AbortSignal));
    expect((await response.json()).data).toEqual({
      bouncedCount: 2, notReady: [], notNotified: [], unreadable: [], forwarded: {}, notForwarded: [],
    });
  });

  it("sends a bounce of another node's item to the service running that node", async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    vi.mocked(robinApi.bounceQueueItems)
      .mockResolvedValueOnce(bounced(1, { b: 'mta-2', c: 'mta-2' }, ['d']))
      .mockResolvedValueOnce(bounced(2));

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b', 'c', 'd'] });

    expect(response.status).toBe(200);
    expect(robinApi.bounceQueueItems).toHaveBeenNthCalledWith(2, ['b', 'c'], 'robin-west', expect.any(AbortSignal));
    // The forwarded bounce gets what is left of the time the first one had.
    const [first, second] = vi.mocked(robinApi.bounceQueueItems).mock.calls;
    expect(second[2]).toBe(first[2]);
    expect((await response.json()).data).toEqual({
      bouncedCount: 3, notReady: ['d'], notNotified: [], unreadable: [], forwarded: { 'robin-west': 2 }, notForwarded: [],
    });
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'QUEUE_BULK_BOUNCE', expect.objectContaining({
      newValues: expect.objectContaining({ bounced: 3, forwarded: { 'robin-west': 2 } }),
    }));
  });

  it('reports the items Robin cannot read, from every node', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    vi.mocked(robinApi.bounceQueueItems)
      .mockResolvedValueOnce({ ...bounced(1, { b: 'mta-2' }), unreadable: ['x'] })
      .mockResolvedValueOnce({ ...bounced(0), unreadable: ['b'] });

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b', 'x'] });

    expect((await response.json()).data.unreadable).toEqual(['x', 'b']);
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'QUEUE_BULK_BOUNCE', expect.objectContaining({
      newValues: expect.objectContaining({ unreadable: 2 }),
    }));
  });

  it('a single bounce follows the owner node too', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    vi.mocked(robinApi.bounceQueueItems)
      .mockResolvedValueOnce(bounced(0, { a: 'mta-2' }))
      .mockResolvedValueOnce(bounced(1));

    const response = await post('/a/bounce?serviceId=robin-east', {});

    expect(robinApi.bounceQueueItems).toHaveBeenNthCalledWith(1, ['a'], 'robin-east', expect.any(AbortSignal));
    expect(robinApi.bounceQueueItems).toHaveBeenNthCalledWith(2, ['a'], 'robin-west', expect.any(AbortSignal));
    expect((await response.json()).data.bouncedCount).toBe(1);
  });

  it('reports items whose owner node no service runs or answers, instead of counting them bounced', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    vi.mocked(robinApi.bounceQueueItems)
      .mockResolvedValueOnce(bounced(0, { a: 'mta-9', b: 'mta-2' }))
      .mockRejectedValueOnce(new robinApi.RobinApiUnavailableError(new Error('down')));

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b'] });

    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.bouncedCount).toBe(0);
    expect(data.notForwarded).toEqual([
      { uid: 'a', nodeId: 'mta-9', reason: 'no enabled Robin service runs this node' },
      { uid: 'b', nodeId: 'mta-2', reason: 'Robin MTA API is unavailable' },
    ]);
  });

  it('asks the owner nodes of a bounce at once, not one after another', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2', 'robin-north': 'mta-3' });
    vi.mocked(getEnabledFleetServices).mockResolvedValue([...robinServices, { serviceId: 'robin-north', name: 'Robin north' } as FleetService]);
    let releaseWest!: () => void;
    const westWaits = new Promise<void>((resolve) => { releaseWest = resolve; });
    vi.mocked(robinApi.bounceQueueItems).mockImplementation(async (_uids, serviceId) => {
      if (serviceId === 'robin-east') return bounced(0, { a: 'mta-2', b: 'mta-3' });
      if (serviceId === 'robin-west') {
        await westWaits;
        return bounced(1);
      }
      // North is asked while west is still bouncing.
      releaseWest();
      return bounced(1);
    });

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b'] });

    expect((await response.json()).data).toEqual({
      bouncedCount: 2, notReady: [], notNotified: [], unreadable: [], forwarded: { 'robin-west': 1, 'robin-north': 1 }, notForwarded: [],
    });
  });

  it("sends a bounce to the owner node on the bouncing service's queue, where another queue names its nodes alike", async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2', 'robin-north': 'mta-2' },
      { 'robin-east': 'queue-a', 'robin-west': 'queue-b', 'robin-north': 'queue-a' });
    vi.mocked(getEnabledFleetServices).mockResolvedValue([...robinServices, { serviceId: 'robin-north', name: 'Robin north' } as FleetService]);
    vi.mocked(robinApi.bounceQueueItems)
      .mockResolvedValueOnce(bounced(0, { a: 'mta-2' }))
      .mockResolvedValueOnce(bounced(1));

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a'] });

    expect(robinApi.bounceQueueItems).toHaveBeenNthCalledWith(2, ['a'], 'robin-north', expect.any(AbortSignal));
    expect((await response.json()).data.forwarded).toEqual({ 'robin-north': 1 });
  });

  it('asks the services for their nodes once for a bounce owned by several nodes no service runs', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    vi.mocked(robinApi.bounceQueueItems).mockResolvedValueOnce(bounced(0, { a: 'mta-7', b: 'mta-8', c: 'mta-9' }));

    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a', 'b', 'c'] });

    expect(response.status).toBe(200);
    expect((await response.json()).data.notForwarded).toHaveLength(3);
    expect(robinApi.getQueueInfo).toHaveBeenCalledTimes(robinServices.length);
  });

  it("lists every state through Robin's JSON queue list when no state is chosen", async () => {
    vi.mocked(robinApi.listQueue).mockResolvedValueOnce({ total: 120, page: 2, limit: 50, items: [] });

    const response = await fetch(`${baseUrl}?page=2&search=abc&serviceId=robin-west`);

    expect(robinApi.listQueue).toHaveBeenCalledWith(
      { page: 2, limit: 50, state: 'READY,CLAIMED,DEAD', protocol: undefined, search: 'abc' }, 'robin-west');
    expect((await response.json()).pagination).toEqual({ page: 2, limit: 50, total: 120, totalPages: 3 });
  });

  it("counts the queue by state from Robin's queue information", async () => {
    nodes({ 'robin-east': 'mta-1' });

    const response = await fetch(`${baseUrl}/stats?serviceId=robin-east`);

    expect((await response.json()).data).toEqual({
      total: 7, byState: { READY: 4, CLAIMED: 1, DEAD: 2 }, nodeId: 'mta-1', backend: 'PostgreSQL',
    });
  });

  it('finds an item by its exact UID among the items whose UID contains it', async () => {
    const item = { uid: 'abc', state: 'READY' } as robinApi.RobinQueueItem;
    vi.mocked(robinApi.listQueue).mockResolvedValue({ total: 2, page: 1, limit: 100,
      items: [{ ...item, uid: 'abcd' }, item] });

    await expect((await fetch(`${baseUrl}/abc`)).json()).resolves.toEqual({ success: true, data: item });
    expect((await fetch(`${baseUrl}/ab`)).status).toBe(404);
  });

  it('lists each service with its queue node, one that does not answer as unreachable, and the rows by owner', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': new robinApi.RobinApiUnavailableError(new Error('down')) });
    const owners = [{ rows: { 'mta-1': { ready: 4, claimed: 1, dead: 2 }, 'mta-old': { ready: 3, claimed: 0, dead: 0 } },
      observedAt: '2026-12-14T10:00:00.000Z', serviceId: 'robin-east' }];
    vi.mocked(getLatestRobinQueueRows).mockResolvedValueOnce(
      owners.map((report) => ({ ...report, observedAt: new Date(report.observedAt) })));

    const { data } = await (await fetch(`${baseUrl}/nodes`)).json();

    expect(data).toEqual({
      services: [
        { serviceId: 'robin-east', name: 'Robin east', reachable: true, nodeId: 'mta-1', queueId: null, backend: 'PostgreSQL',
          counts: { ready: 4, claimed: 1, dead: 2, active: 5 } },
        { serviceId: 'robin-west', name: 'Robin west', reachable: false, error: 'Robin MTA API is unavailable',
          nodeId: null, queueId: null, backend: null, counts: null },
      ],
      owners,
    });
  });

  it('lists the queue each service uses, and the one a stopped service last used', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' }, { 'robin-east': 'queue-a', 'robin-west': 'queue-b' });
    await fetch(`${baseUrl}/nodes`);
    nodes({ 'robin-east': 'mta-1', 'robin-west': new robinApi.RobinApiUnavailableError(new Error('down')) }, { 'robin-east': 'queue-a' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NODE_LIST_FRESH_MS);
    onTestFinished(() => clock.mockRestore());

    const { data } = await (await fetch(`${baseUrl}/nodes`)).json();

    expect(data.services).toMatchObject([
      { serviceId: 'robin-east', reachable: true, queueId: 'queue-a' },
      { serviceId: 'robin-west', reachable: false, nodeId: 'mta-2', queueId: 'queue-b' },
    ]);
  });

  it('asks the services once for pages listing the nodes together or within seconds of each other', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });

    await Promise.all([fetch(`${baseUrl}/nodes`), fetch(`${baseUrl}/nodes`)]);
    const { data } = await (await fetch(`${baseUrl}/nodes`)).json();

    expect(robinApi.getQueueInfo).toHaveBeenCalledTimes(robinServices.length);
    expect(data.services.map((service: { nodeId: string }) => service.nodeId)).toEqual(['mta-1', 'mta-2']);
  });

  it('still lists the services when the rows by owner cannot be read', async () => {
    nodes({ 'robin-east': 'mta-1' });
    vi.mocked(getLatestRobinQueueRows).mockRejectedValueOnce(new Error('database down'));

    const { data } = await (await fetch(`${baseUrl}/nodes`)).json();

    expect(data.owners).toBeNull();
    expect(data.services).toHaveLength(2);
  });

  it('names the node a stopped service last ran, to retire it, but does not send bounces to it', async () => {
    nodes({ 'robin-east': 'mta-1', 'robin-west': 'mta-2' });
    await fetch(`${baseUrl}/nodes`);
    nodes({ 'robin-east': 'mta-1', 'robin-west': new robinApi.RobinApiUnavailableError(new Error('down')) });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NODE_LIST_FRESH_MS);
    onTestFinished(() => clock.mockRestore());

    const { data } = await (await fetch(`${baseUrl}/nodes`)).json();
    expect(data.services[1]).toMatchObject({ serviceId: 'robin-west', reachable: false, nodeId: 'mta-2' });

    vi.mocked(robinApi.bounceQueueItems).mockResolvedValueOnce(bounced(0, { a: 'mta-2' }));
    const response = await post('/bulk/bounce?serviceId=robin-east', { uids: ['a'] });

    expect(robinApi.bounceQueueItems).toHaveBeenCalledTimes(1);
    expect((await response.json()).data.notForwarded).toEqual([
      { uid: 'a', nodeId: 'mta-2', reason: 'Robin west, which ran this node, does not answer' },
    ]);
  });

  it.each([
    [{}],
    [{ fromNode: 'mta-1', unowned: true }],
    [{ fromNode: ' ' }],
    [{ unowned: 'yes' }],
    [{ fromNode: 'mta-1', dryRun: 'true' }],
  ])('refuses an adoption that is not exactly one of fromNode or unowned: %j', async (body) => {
    const response = await post('/adopt?serviceId=robin-west', body);

    expect(response.status).toBe(400);
    expect(robinApi.adoptQueue).not.toHaveBeenCalled();
  });

  it('audits an adoption but not its dry run', async () => {
    const result = { nodeId: 'mta-2', fromNode: 'mta-1', unowned: false, dryRun: true, adoptedCount: 3,
      adopted: ['a', 'b', 'c'], missingFiles: ['d'], notReady: [] };
    vi.mocked(robinApi.adoptQueue).mockResolvedValue(result);

    expect((await post('/adopt?serviceId=robin-west', { fromNode: 'mta-1', dryRun: true })).status).toBe(200);
    expect(logAudit).not.toHaveBeenCalled();

    await post('/adopt?serviceId=robin-west', { fromNode: 'mta-1' });
    expect(robinApi.adoptQueue).toHaveBeenLastCalledWith({ fromNode: 'mta-1', dryRun: false }, 'robin-west');
    expect(logAudit).toHaveBeenCalledWith(expect.anything(), 'QUEUE_ADOPT', expect.objectContaining({
      entityId: 'robin-west',
      newValues: { fromNode: 'mta-1', dryRun: false, adoptedCount: 3, missingFiles: 1, notReady: 0, unreadable: 0 },
    }));

    await post('/adopt', { unowned: true });
    expect(robinApi.adoptQueue).toHaveBeenLastCalledWith({ unowned: true, dryRun: false }, undefined);
  });

  it("returns Robin's refusal as a 502", async () => {
    vi.mocked(robinApi.retryQueueItem).mockRejectedValueOnce(new robinApi.RobinApiRejectedError(404, 'No such queue item'));

    const response = await post('/abc/retry', {});

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Robin rejected the request (HTTP 404): No such queue item',
    });
  });

  it('returns 503 when Robin cannot be reached', async () => {
    vi.mocked(robinApi.retryQueueItems).mockRejectedValueOnce(new robinApi.RobinApiUnavailableError(new Error('down')));

    const response = await post('/bulk/retry', { uids: ['a'] });

    expect(response.status).toBe(503);
  });
});
