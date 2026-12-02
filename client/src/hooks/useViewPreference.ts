import { createContext, useCallback, useContext, useEffect, useRef, useState, type SetStateAction } from 'react';
import { REFRESH_OPTIONS } from '../utils/telemetry';

/** Preferences are local to this browser, account and section. */
export const ViewPreferenceScope = createContext<string | null>(null);

export function useViewPreference<T>(name: string, fallback: T, valid: (value: unknown) => value is T) {
  const account = useContext(ViewPreferenceScope);
  const key = account ? `robin-admin.view.${account}.${name}` : null;
  const read = () => {
    try {
      const value: unknown = key ? JSON.parse(localStorage.getItem(key) ?? 'null') : null;
      return valid(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const [stored, setStored] = useState(() => ({ key, value: read() }));
  const value = (stored.key === key ? stored.value : read()) ?? fallback;
  const latest = useRef({ read, fallback });
  latest.current = { read, fallback };
  const setValue = useCallback((change: SetStateAction<T>) => {
    setStored(previous => {
      const current = (previous.key === key ? previous.value : latest.current.read()) ?? latest.current.fallback;
      const next = typeof change === 'function' ? (change as (value: T) => T)(current) : change;
      return { key, value: next };
    });
  }, [key]);
  useEffect(() => {
    if (!key || stored.key !== key || stored.value === undefined) return;
    try { localStorage.setItem(key, JSON.stringify(stored.value)); }
    catch { /* A blocked or full browser store must not prevent changing the view. */ }
  }, [key, stored]);
  return [value, setValue] as const;
}

export const isRefreshInterval = (value: unknown): value is number => typeof value === 'number' && REFRESH_OPTIONS.some(option => option.value === value);

export function useRefreshPreference(section: string, fallback = 60, override?: number) {
  const [saved, save] = useViewPreference(`${section}.refresh`, isRefreshInterval(fallback) ? fallback : 0, isRefreshInterval);
  const explicit = override !== undefined && isRefreshInterval(override) ? override : undefined;
  useEffect(() => {
    if (explicit !== undefined) save(explicit);
  }, [explicit, save]);
  return [explicit ?? saved, save] as const;
}
