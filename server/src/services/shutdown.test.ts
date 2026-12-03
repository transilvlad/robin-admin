import http from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdownHandler } from './shutdown.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('graceful shutdown', () => {
  it('lets an active HTTP request and background work finish before closing resources', async () => {
    const responseReady = deferred();
    const requestStarted = deferred();
    const backgroundReady = deferred();
    const server = http.createServer(async (_req, res) => {
      requestStarted.resolve();
      await responseReady.promise;
      res.end('completed');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as import('node:net').AddressInfo;
    const response = fetch(`http://127.0.0.1:${address.port}`).then(res => res.text());
    await requestStarted.promise;
    const closeResources = vi.fn(async () => {});
    const stopJobs = vi.fn(async () => {});
    const releaseLeaderLock = vi.fn(async () => {});
    const shutdown = createShutdownHandler({
      closeHttp: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
      stopJobs, drainJobs: () => backgroundReady.promise, releaseLeaderLock, closeResources,
    });
    try {
      const first = shutdown();
      expect(shutdown()).toBe(first);
      expect(server.listening).toBe(false);
      expect(stopJobs).toHaveBeenCalledTimes(1);
      expect(releaseLeaderLock).not.toHaveBeenCalled();
      expect(closeResources).not.toHaveBeenCalled();
      responseReady.resolve();
      expect(await response).toBe('completed');
      expect(releaseLeaderLock).not.toHaveBeenCalled();
      expect(closeResources).not.toHaveBeenCalled();
      backgroundReady.resolve();
      await first;
      expect(releaseLeaderLock).toHaveBeenCalledTimes(1);
      expect(closeResources).toHaveBeenCalledTimes(1);
      expect(releaseLeaderLock.mock.invocationCallOrder[0]).toBeLessThan(closeResources.mock.invocationCallOrder[0]);
    } finally {
      responseReady.resolve();
      backgroundReady.resolve();
      server.closeAllConnections();
      if (server.listening) server.close();
    }
  });

  it('does not close resources under timed-out work, even if it later settles', async () => {
    vi.useFakeTimers();
    const work = deferred();
    const closeResources = vi.fn(async () => {});
    const releaseLeaderLock = vi.fn(async () => {});
    const shutdown = createShutdownHandler({
      closeHttp: async () => {}, stopJobs: async () => {},
      drainJobs: () => work.promise, releaseLeaderLock, closeResources, timeoutMs: 100,
    });
    const result = expect(shutdown()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(100);
    await result;
    work.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(releaseLeaderLock).not.toHaveBeenCalled();
    expect(closeResources).not.toHaveBeenCalled();
  });

  it('keeps resources open if a producer cannot stop', async () => {
    const closeResources = vi.fn(async () => {});
    const releaseLeaderLock = vi.fn(async () => {});
    const shutdown = createShutdownHandler({
      closeHttp: async () => {}, stopJobs: async () => { throw new Error('stop failed'); },
      drainJobs: async () => {}, releaseLeaderLock, closeResources,
    });
    await expect(shutdown()).rejects.toThrow('stop failed');
    expect(releaseLeaderLock).not.toHaveBeenCalled();
    expect(closeResources).not.toHaveBeenCalled();
  });
});
