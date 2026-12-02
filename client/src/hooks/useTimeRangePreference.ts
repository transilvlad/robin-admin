import { useEffect, useMemo } from 'react';
import { hasTimeRange, parseTimeRange, RANGE_PRESETS, type TimeRange } from '../utils/telemetry';
import { useViewPreference } from './useViewPreference';
import { writeTimeRange } from '../utils/telemetry';
import type { SearchParamsUpdate } from './useSearchParamsUpdater';

function isTimeRange(value: unknown): value is TimeRange {
  if (!value || typeof value !== 'object') return false;
  const range = value as Partial<TimeRange>;
  if (range.kind === 'relative') return RANGE_PRESETS.some(preset => preset.value === range.preset);
  return range.kind === 'absolute' && Number.isFinite(range.from) && Number.isFinite(range.to)
    && typeof range.from === 'number' && typeof range.to === 'number' && range.from < range.to;
}

export function useTimeRangePreference(section: string, params: URLSearchParams, fallback: TimeRange) {
  const [saved, save] = useViewPreference(`${section}.range`, fallback, isTimeRange);
  const explicit = hasTimeRange(params);
  const key = explicit ? JSON.stringify(parseTimeRange(params)) : JSON.stringify(saved);
  const range = useMemo(() => JSON.parse(key) as TimeRange, [key]);
  useEffect(() => {
    if (explicit) save(range);
  }, [explicit, range, save]);
  return range;
}

/** Include restored choices in copied links as well as in the visible controls. */
export function useRestoreViewParams(params: URLSearchParams, update: SearchParamsUpdate, range: TimeRange, refreshSeconds: number, ready = true) {
  const missingRange = !hasTimeRange(params);
  const missingRefresh = !params.has('refresh');
  useEffect(() => {
    if (!ready || (!missingRange && !missingRefresh)) return;
    update(next => {
      if (!hasTimeRange(next)) writeTimeRange(next, range, true);
      if (!next.has('refresh')) next.set('refresh', String(refreshSeconds));
    }, true);
  }, [ready, missingRange, missingRefresh, update, range, refreshSeconds]);
}
