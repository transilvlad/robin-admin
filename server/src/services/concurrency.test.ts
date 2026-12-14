import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from './concurrency.js';

describe('mapWithConcurrency', () => {
  it('keeps the results in the order of the items, however the work finishes', async () => {
    const delays = [30, 10, 20, 0];

    const results = await mapWithConcurrency(delays, 2, async (delay) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return delay;
    });

    expect(results).toEqual(delays);
  });

  it('runs no more than the limit at once', async () => {
    let running = 0;
    let most = 0;

    await mapWithConcurrency(Array.from({ length: 10 }, (_, index) => index), 3, async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    });

    expect(most).toBe(3);
  });

  it.each([0, -2, Number.NaN, undefined as unknown as number])('still runs every item when the limit is %s', async (limit) => {
    await expect(mapWithConcurrency([1, 2, 3], limit, async (item) => item * 2)).resolves.toEqual([2, 4, 6]);
  });

  it('handles no items', async () => {
    await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });

  it('rejects when the work does', async () => {
    await expect(mapWithConcurrency([1, 2], 2, async (item) => {
      if (item === 2) throw new Error('failed');
      return item;
    })).rejects.toThrow('failed');
  });
});
