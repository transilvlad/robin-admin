import { describe, expect, it, vi } from 'vitest';

describe('background task draining', () => {
  it('waits for follow-up database work without starting new scheduled work after stopping', async () => {
    vi.resetModules();
    const tasks = await import('./background-tasks.js');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    const current = tasks.runBackgroundTask(async () => {
      await blocked;
      writes.push('follow-up database write');
    });
    tasks.stopBackgroundTasks();
    let drained = false;
    const drain = tasks.drainBackgroundTasks().then(() => { drained = true; });
    await tasks.runBackgroundTask(async () => { writes.push('unexpected new job'); });
    expect(drained).toBe(false);
    expect(writes).toEqual([]);
    release();
    await Promise.all([current, drain]);
    expect(writes).toEqual(['follow-up database write']);
    expect(drained).toBe(true);
  });

  it('removes rejected work without hiding the caller error', async () => {
    vi.resetModules();
    const tasks = await import('./background-tasks.js');
    await expect(tasks.runBackgroundTask(async () => { throw new Error('database unavailable'); })).rejects.toThrow('database unavailable');
    await expect(tasks.drainBackgroundTasks()).resolves.toBeUndefined();
  });
});
