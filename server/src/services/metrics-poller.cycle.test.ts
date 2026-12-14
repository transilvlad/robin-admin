import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as redisService from './redis.js';
import { query } from '../db/connection.js';
import { getConfig } from '../db/queries/config.js';
import { getEnabledFleetServices } from '../db/queries/fleet-services.js';
import { recordFleetServiceObservation } from '../db/queries/fleet-service-observations.js';
import { startMetricsPoller, stopMetricsPoller } from './metrics-poller.js';

vi.mock('../db/connection.js');
vi.mock('../db/queries/service-metrics.js');
vi.mock('../db/queries/config.js');
vi.mock('../db/queries/fleet-services.js');
vi.mock('../db/queries/fleet-service-observations.js', () => ({
  recordFleetServiceObservation: vi.fn(),
}));
vi.mock('./redis.js', () => ({
  getRedisLiveMetrics: vi.fn(),
  getRedisRawStats: vi.fn(),
  pruneRedisClients: vi.fn(),
}));
vi.mock('./postgres.js', () => ({
  getPostgresLiveMetrics: vi.fn(),
  getPostgresRawStats: vi.fn(),
  prunePostgresPools: vi.fn(),
}));
vi.mock('./mariadb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./mariadb.js')>(),
  pruneMariadbPools: vi.fn(),
}));

const POLL_INTERVAL_MS = 300_000;
const SERVICE_DEADLINE_MS = 30_000;

function redisServices(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    serviceId: `redis-${index + 1}`,
    serviceType: 'redis',
    collectionMode: 'direct',
    metricsUrl: `redis://cache-${index + 1}:6379`,
  }));
}

describe('metrics poll cycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(query).mockReset();
    vi.mocked(getConfig).mockResolvedValue({ metricsPollIntervalMs: POLL_INTERVAL_MS } as never);
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });

  afterEach(async () => {
    await stopMetricsPoller();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('polls at most eight services at a time', async () => {
    vi.mocked(getEnabledFleetServices).mockResolvedValue(redisServices(20) as never);
    let running = 0;
    let most = 0;
    vi.mocked(redisService.getRedisLiveMetrics).mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      return null;
    });

    startMetricsPoller();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(redisService.getRedisLiveMetrics).toHaveBeenCalledTimes(20);
    expect(most).toBe(8);
  });

  it('goes on without a service that hangs, counts it unreachable, and does not poll it again until it returns', async () => {
    vi.mocked(getEnabledFleetServices).mockResolvedValue(redisServices(2) as never);
    let release: (value: null) => void = () => undefined;
    let released = false;
    vi.mocked(redisService.getRedisLiveMetrics).mockImplementation(async (serviceId) => (
      serviceId === 'redis-1' && !released ? new Promise<null>((resolve) => { release = resolve; }) : null
    ));

    startMetricsPoller();
    await vi.advanceTimersByTimeAsync(SERVICE_DEADLINE_MS - 1);
    expect(recordFleetServiceObservation).not.toHaveBeenCalledWith(expect.objectContaining({ fleetServiceId: 1 }));

    await vi.advanceTimersByTimeAsync(1);
    expect(recordFleetServiceObservation).toHaveBeenCalledWith(
      { fleetServiceId: 1, reachable: false, errorCode: 'collection_timeout' });

    // The next cycle skips the hung service and still polls the other one.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(vi.mocked(redisService.getRedisLiveMetrics).mock.calls.map(([serviceId]) => serviceId))
      .toEqual(['redis-1', 'redis-2', 'redis-2']);

    // Once its poll returns, the service is polled again.
    released = true;
    release(null);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(vi.mocked(redisService.getRedisLiveMetrics).mock.calls.map(([serviceId]) => serviceId))
      .toEqual(['redis-1', 'redis-2', 'redis-2', 'redis-1', 'redis-2']);
  });

  it('does not count a service unreachable when only storing its metrics overran the deadline', async () => {
    vi.mocked(getEnabledFleetServices).mockResolvedValue(redisServices(1) as never);
    vi.mocked(redisService.getRedisLiveMetrics).mockResolvedValue(
      { serviceId: 'redis-1', reachable: true, timestamp: new Date() } as never);
    let stored: (value: never) => void = () => undefined;
    vi.mocked(query).mockImplementation(() => new Promise((resolve) => { stored = resolve; }));

    startMetricsPoller();
    await vi.advanceTimersByTimeAsync(SERVICE_DEADLINE_MS);
    expect(recordFleetServiceObservation).not.toHaveBeenCalled();

    // The next cycle leaves the service alone until its metrics are stored, and counts nothing.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(redisService.getRedisLiveMetrics).toHaveBeenCalledTimes(1);
    expect(recordFleetServiceObservation).not.toHaveBeenCalled();

    vi.mocked(query).mockResolvedValue({ rows: [] } as never);
    stored({ rows: [] } as never);
    await vi.advanceTimersByTimeAsync(100);
    expect(recordFleetServiceObservation).toHaveBeenCalledWith(expect.objectContaining({ fleetServiceId: 1, reachable: true }));
  });

  it('waits on stopping for a poll that overran its deadline, as for the cycle', async () => {
    vi.mocked(getEnabledFleetServices).mockResolvedValue(redisServices(1) as never);
    let release: (value: null) => void = () => undefined;
    vi.mocked(redisService.getRedisLiveMetrics).mockImplementation(() => new Promise<null>((resolve) => { release = resolve; }));
    startMetricsPoller();
    await vi.advanceTimersByTimeAsync(SERVICE_DEADLINE_MS);
    expect(recordFleetServiceObservation).toHaveBeenCalledWith(
      { fleetServiceId: 1, reachable: false, errorCode: 'collection_timeout' });

    let stopped = false;
    const stopping = stopMetricsPoller().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);

    release(null);
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBe(true);
    await stopping;
  });
});
