import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { useRefreshPreference, ViewPreferenceScope } from './useViewPreference';
import { useTimeRangePreference } from './useTimeRangePreference';

const wrapper = ({ children }: { children: ReactNode }) => <ViewPreferenceScope value="account-a">{children}</ViewPreferenceScope>;

describe('view preferences', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('remembers Off across visits while keeping sections separate', () => {
    const first = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    act(() => first.result.current[1](0));
    first.unmount();
    const second = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    const other = renderHook(() => useRefreshPreference('fleet'), { wrapper });
    expect(second.result.current[0]).toBe(0);
    expect(other.result.current[0]).toBe(60);
  });

  it('isolates preferences between accounts', () => {
    localStorage.setItem('robin-admin.view.account-b.monitoring.refresh', '300');
    const first = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    expect(first.result.current[0]).toBe(60);
  });

  it('lets an explicit URL override the saved value, including zero', () => {
    localStorage.setItem('robin-admin.view.account-a.telemetry.refresh', '300');
    const { result, rerender } = renderHook(({ override }: { override?: number }) => useRefreshPreference('telemetry', 60, override), { wrapper, initialProps: { override: 0 as number | undefined } });
    expect(result.current[0]).toBe(0);
    rerender({ override: undefined });
    expect(result.current[0]).toBe(0);
  });

  it('uses a dashboard default when it arrives and there is no saved choice', () => {
    const { result, rerender } = renderHook(({ fallback }) => useRefreshPreference('dashboard', fallback), { wrapper, initialProps: { fallback: 0 } });
    rerender({ fallback: 60 });
    expect(result.current[0]).toBe(60);
  });

  it('restores separate choices when switching dashboards without unmounting', () => {
    const { result, rerender } = renderHook(({ section }) => useRefreshPreference(section), { wrapper, initialProps: { section: 'dashboard-a' } });
    act(() => result.current[1](0));
    rerender({ section: 'dashboard-b' });
    expect(result.current[0]).toBe(60);
    act(() => result.current[1](300));
    rerender({ section: 'dashboard-a' });
    expect(result.current[0]).toBe(0);
  });

  it('rejects malformed or unsupported stored intervals', () => {
    localStorage.setItem('robin-admin.view.account-a.monitoring.refresh', '{broken');
    const first = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    expect(first.result.current[0]).toBe(60);
    first.unmount();
    localStorage.setItem('robin-admin.view.account-a.monitoring.refresh', '1');
    const second = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    expect(second.result.current[0]).toBe(60);
  });

  it('works in memory if browser storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Blocked'); });
    const { result } = renderHook(() => useRefreshPreference('monitoring'), { wrapper });
    act(() => result.current[1](300));
    expect(result.current[0]).toBe(300);
  });

  it('restores a range and honours explicit historical links', () => {
    const first = renderHook(() => useTimeRangePreference('logs', new URLSearchParams('range=24h'), { kind: 'relative', preset: '1h' }), { wrapper });
    first.unmount();
    const second = renderHook(({ params }) => useTimeRangePreference('logs', new URLSearchParams(params), { kind: 'relative', preset: '1h' }), { wrapper, initialProps: { params: '' } });
    expect(second.result.current).toEqual({ kind: 'relative', preset: '24h' });
    second.rerender({ params: 'from=100&to=200' });
    expect(second.result.current).toEqual({ kind: 'absolute', from: 100, to: 200 });
  });
});
