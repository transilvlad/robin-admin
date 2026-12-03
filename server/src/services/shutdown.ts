interface ShutdownSteps {
  closeHttp: () => Promise<void>;
  stopJobs: () => Promise<void>;
  drainJobs: () => Promise<void>;
  releaseLeaderLock: () => Promise<void>;
  closeResources: () => Promise<void>;
  timeoutMs?: number;
}

/** A single shutdown attempt; resources stay open if draining times out. */
export function createShutdownHandler(steps: ShutdownSteps): () => Promise<void> {
  let pending: Promise<void> | null = null;
  return () => {
    if (pending) return pending;
    let expired = false;
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error('Graceful shutdown timed out before draining completed'));
      }, steps.timeoutMs ?? 8000);
    });
    const drain = (async () => {
      // closeHttp stops accepting connections synchronously, then waits for
      // active responses while the producers stop using their existing pools.
      const requests = steps.closeHttp();
      // Attach immediately so an early listener error cannot go unhandled.
      await Promise.all([requests, steps.stopJobs()]);
      await steps.drainJobs();
      if (!expired) {
        await steps.releaseLeaderLock();
        if (!expired) await steps.closeResources();
      }
    })();
    pending = Promise.race([drain, timeout]).finally(() => clearTimeout(timer));
    return pending;
  };
}
