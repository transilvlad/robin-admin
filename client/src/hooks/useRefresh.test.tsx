import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRefresh } from './useRefresh';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('useRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('loads once with polling off and still allows manual refresh', async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useRefresh(read, { intervalSeconds: 0 }));
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.refresh(); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current.lastUpdated).toBeInstanceOf(Date);
  });

  it('coalesces manual and scheduled refreshes while a read is in flight', async () => {
    const pending = deferred();
    const read = vi.fn(() => pending.promise);
    const { result } = renderHook(() => useRefresh(read, { intervalSeconds: 30 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); void result.current.refresh(); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('aborts obsolete results and serialises a changed query behind the active read', async () => {
    const pending = deferred();
    const first = vi.fn((_signal: AbortSignal) => pending.promise);
    const second = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(({ read }) => useRefresh(read, { intervalSeconds: 0 }), { initialProps: { read: first } });
    rerender({ read: second });
    rerender({ read: third });
    expect(first.mock.calls[0][0].aborted).toBe(true);
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    await act(async () => { pending.resolve(); });
    expect(second).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
    expect(result.current.refreshing).toBe(false);
  });

  it('reads again after a mutation if an earlier read was already in flight', async () => {
    const pending = deferred();
    const read = vi.fn().mockImplementationOnce(() => pending.promise).mockResolvedValue(undefined);
    const { result } = renderHook(() => useRefresh(read, { intervalSeconds: 0 }));
    const refresh = result.current.refresh({ afterPending: true });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(); await refresh; });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('pauses hidden tabs and makes one catch-up read on return', async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    renderHook(() => useRefresh(read, { intervalSeconds: 30 }));
    await act(async () => {});
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not duplicate polling after visibility changes during a slow read', async () => {
    const pending = deferred();
    const read = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(() => pending.promise).mockResolvedValue(undefined);
    renderHook(() => useRefresh(read, { intervalSeconds: 30 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(60_000);
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      pending.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('pauses polling while editing but permits an explicit refresh', async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(({ paused }) => useRefresh(read, { intervalSeconds: 30, paused }), { initialProps: { paused: true } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.refresh(); });
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ paused: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('retains the last successful timestamp on failure and recovers', async () => {
    const read = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(undefined);
    const { result } = renderHook(() => useRefresh(read, { intervalSeconds: 0 }));
    await act(async () => {});
    const updated = result.current.lastUpdated;
    await act(async () => { await result.current.refresh(); });
    expect(result.current.failed).toBe(true);
    expect(result.current.lastUpdated).toBe(updated);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.failed).toBe(true);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.failed).toBe(false);
  });

  it('cleans up polling and aborts a pending read when unmounted', async () => {
    const pending = deferred();
    const read = vi.fn((_signal: AbortSignal) => pending.promise);
    const { unmount } = renderHook(() => useRefresh(read, { intervalSeconds: 30 }));
    unmount();
    expect(read.mock.calls[0][0].aborted).toBe(true);
    await act(async () => { pending.resolve(); await vi.advanceTimersByTimeAsync(90_000); });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('handles Strict Mode cleanup without overlapping reads', async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    renderHook(() => useRefresh(read, { intervalSeconds: 30 }), { wrapper: StrictMode });
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0][0].aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
