import { afterEach, describe, expect, it, vi } from 'vitest';
import { LongPoll } from './long-poll.js';

describe('LongPoll', () => {
  afterEach(() => vi.useRealTimers());

  it('re-checks on each interval until a result arrives', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const result = new LongPoll(100).wait(1_000, async () => (++calls === 3 ? 'ready' : null));
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe('ready');
    expect(calls).toBe(3);
  });

  it('returns null once the wait is over', async () => {
    vi.useFakeTimers();
    const result = new LongPoll(100).wait(250, async () => null);
    await vi.advanceTimersByTimeAsync(300);
    await expect(result).resolves.toBeNull();
  });

  it('re-checks at once when woken, including during a check', async () => {
    vi.useFakeTimers();
    const poll = new LongPoll(10_000);
    let calls = 0;
    const result = poll.wait(60_000, async () => {
      calls += 1;
      if (calls === 1) poll.wake();
      return calls === 3 ? 'ready' : null;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    poll.wake();
    await expect(result).resolves.toBe('ready');
  });

  it('stops when cancelled', async () => {
    vi.useFakeTimers();
    const poll = new LongPoll(10_000);
    const result = poll.wait(60_000, async () => null);
    await vi.advanceTimersByTimeAsync(0);
    poll.cancel();
    await expect(result).resolves.toBeNull();
  });
});
