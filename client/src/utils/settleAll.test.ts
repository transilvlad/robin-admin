import { describe, expect, it } from 'vitest';
import { settleAll } from './settleAll';

describe('settleAll', () => {
  it('does not release a failed refresh while another read is still running', async () => {
    let finish!: (value: string) => void;
    let settled = false;
    const failure = new Error('Unavailable');
    const read = settleAll([Promise.reject(failure), new Promise<string>(resolve => { finish = resolve; })] as const);
    const outcome = read.catch(error => { settled = true; return error; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    finish('done');
    expect(await outcome).toBe(failure);
  });

  it('preserves the result order and tuple types', async () => {
    expect(await settleAll([Promise.resolve(3), Promise.resolve('ready')] as const)).toEqual([3, 'ready']);
  });
});
