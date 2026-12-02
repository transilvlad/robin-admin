import { useCallback, useEffect, useRef, useState } from 'react';

interface RefreshOptions {
  intervalSeconds: number;
  paused?: boolean;
  refreshOnMount?: boolean;
}

/** Serialises initial, manual and scheduled reads. Loaders must ignore aborted results. */
export function useRefresh(read: (signal: AbortSignal) => Promise<boolean | void>, {
  intervalSeconds, paused = false, refreshOnMount = true,
}: RefreshOptions) {
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = useRef<Promise<void> | null>(null);
  const run = useRef<(afterPending?: boolean) => Promise<void>>(async () => {});
  const lastAttempt = useRef(0);
  const refresh = useCallback((options?: { afterPending?: boolean }) => run.current(options?.afterPending), []);

  useEffect(() => {
    const controller = new AbortController();
    let active: Promise<void> | null = null;
    run.current = (afterPending = false) => {
      if (active) return afterPending ? active.then(() => refresh()) : active;
      const previous = busy.current;
      const task = (async () => {
        if (previous) await previous;
        if (controller.signal.aborted) return;
        lastAttempt.current = Date.now();
        setRefreshing(true);
        try {
          const success = await read(controller.signal);
          if (!controller.signal.aborted) {
            setFailed(success === false);
            if (success !== false) setLastUpdated(new Date());
          }
        } catch {
          if (!controller.signal.aborted) setFailed(true);
        } finally {
          if (!controller.signal.aborted) setRefreshing(false);
        }
      })();
      active = task;
      busy.current = task;
      void task.then(() => { active = null; });
      return task;
    };
    setLastUpdated(null);
    setFailed(false);
    setRefreshing(false);
    if (refreshOnMount) void refresh();
    return () => { controller.abort(); };
  }, [read, refreshOnMount, refresh]);

  useEffect(() => {
    if (!intervalSeconds || paused) return;
    let disposed = false;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (expected = revision) => {
      if (disposed || expected !== revision || document.visibilityState === 'hidden') return;
      timer = setTimeout(async () => {
        if (disposed || document.visibilityState === 'hidden') return;
        await refresh();
        schedule(expected);
      }, intervalSeconds * 1000);
    };
    const visibility = () => {
      revision += 1;
      const expected = revision;
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastAttempt.current >= intervalSeconds * 1000) {
        void refresh().then(() => schedule(expected));
      } else schedule();
    };
    schedule();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [intervalSeconds, paused, refresh]);

  return { refresh, refreshing, lastUpdated, failed, paused };
}
