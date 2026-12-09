/**
 * Waits for a result by re-checking PostgreSQL, so it works across replicas.
 * wake() re-checks at once for changes made by this process; cancel() ends
 * the wait, for example when the client disconnects.
 */
export class LongPoll {
  private cancelled = false;
  private woken = false;
  private resume: (() => void) | null = null;

  constructor(private readonly intervalMs: number) {}

  wake(): void {
    this.woken = true;
    this.resume?.();
  }

  cancel(): void {
    this.cancelled = true;
    this.resume?.();
  }

  /** Runs check until it returns a value other than null, the time is up, or the poll is cancelled. */
  async wait<T>(waitMs: number, check: () => Promise<T | null>): Promise<T | null> {
    const deadline = Date.now() + waitMs;
    while (!this.cancelled) {
      this.woken = false;
      const result = await check();
      if (result !== null) return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.cancelled) break;
      // A wake during check() must not be lost while we start sleeping.
      if (!this.woken) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, Math.min(this.intervalMs, remaining));
          function done() {
            clearTimeout(timer);
            resolve();
          }
          this.resume = done;
        });
        this.resume = null;
      }
    }
    return null;
  }
}
