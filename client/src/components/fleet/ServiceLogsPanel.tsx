import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshControls } from '../ui/RefreshControls';
import { useRefresh } from '../../hooks/useRefresh';
import { useRefreshPreference, useViewPreference } from '../../hooks/useViewPreference';
import { Link } from 'react-router-dom';
import { ScrollText, TextSearch } from 'lucide-react';
import { configApi, logsApi } from '../../api/client';
import { useFeatures } from '../../context/FeaturesContext';
import type { FleetServiceType, ServiceLogs } from '../../types';

const LINE_OPTIONS = [100, 200, 500, 1000];

/**
 * Recent-logs viewer for a co-located fleet service. Reads via the shared
 * `/api/logs` endpoint (journald → log file). Shows a clear "unavailable"
 * state when robin-admin is not co-located with the service.
 */
export function ServiceLogsPanel({ serviceType, serviceId }: { serviceType: FleetServiceType; serviceId: string | undefined }) {
  const { features } = useFeatures();
  const [logs, setLogs] = useState<ServiceLogs | null>(null);
  const [defaultLines, setDefaultLines] = useState(200);
  const [lines, setLines] = useViewPreference(`service-logs.${serviceType}.lines`, defaultLines, (value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10000);
  const [refreshSeconds, setRefreshSeconds] = useRefreshPreference(`service-logs.${serviceType}`, 0);
  const [lineOptions, setLineOptions] = useState(LINE_OPTIONS);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [autoScroll, setAutoScroll] = useViewPreference(`service-logs.${serviceType}.follow`, true, (value): value is boolean => typeof value === 'boolean');
  const logRef = useRef<HTMLPreElement>(null);
  const effectiveLines = Math.max(...lineOptions.filter(option => option <= lines), Math.min(...lineOptions));
  const readLogs = useCallback(async (signal: AbortSignal) => {
    if (!serviceId) {
      setLogs(null);
      return;
    }
    setIsLoading(true);
    setError('');
    try {
      const response = await logsApi.get(serviceType, serviceId, effectiveLines);
      if (!signal.aborted) setLogs(response.data ?? null);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : 'Failed to load logs');
      return false;
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, [serviceType, serviceId, effectiveLines]);
  const { refresh: load, ...refreshState } = useRefresh(readLogs, { intervalSeconds: refreshSeconds });

  useEffect(() => {
    configApi.get()
      .then((response) => {
        const config = response.data;
        if (!config) return;
        const max = Math.max(config.logDefaultLines, config.logMaxLines);
        const options = [...new Set([...LINE_OPTIONS, config.logDefaultLines, max])]
          .filter((value) => value > 0 && value <= max)
          .sort((a, b) => a - b);
        setLineOptions(options);
        setDefaultLines(config.logDefaultLines);
      })
      .catch(() => {
        setLineOptions(LINE_OPTIONS);
      });
  }, []);

  useEffect(() => {
    if (autoScroll && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  return (
    <div className="card p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScrollText className="h-5 w-5 text-gray-500" />
          <h2 className="text-lg font-semibold">Recent logs</h2>
          {logs?.source && (
            <span className="rounded-full bg-gray-100 px-2.5 py-0.5 font-mono text-xs text-gray-600 dark:bg-robin-gray-800 dark:text-gray-300">
              {logs.source}
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          {features.logs && serviceId && (
            <Link
              to={`/logs?service=${encodeURIComponent(serviceId)}`}
              className="flex items-center gap-1 text-sm text-robin-orange hover:underline"
            >
              <TextSearch className="h-4 w-4" />
              Search history
            </Link>
          )}
          <label className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(event) => setAutoScroll(event.target.checked)}
              className="h-4 w-4 accent-robin-orange"
            />
            Follow latest
          </label>
          <label className="text-sm text-gray-500 dark:text-gray-400">
            Lines
            <select
              value={effectiveLines}
              onChange={(event) => setLines(Number(event.target.value))}
              className="ml-2 rounded-md border border-gray-200 bg-white px-2 py-1 text-sm dark:border-robin-gray-700 dark:bg-robin-gray-800"
            >
              {lineOptions.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          <RefreshControls {...refreshState} intervalSeconds={refreshSeconds} onIntervalChange={setRefreshSeconds} onRefresh={() => void load()} />
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">
          {error}
        </div>
      )}

      {!error && logs && !logs.available && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200">
          {logs.error ?? 'Logs are unavailable for this service in the current environment.'}
        </div>
      )}

      {!error && logs?.available && (
        <>
          {logs.counters && (
            <div className="mb-3 space-y-2">
              <dl className="grid grid-cols-2 gap-3 rounded-lg bg-gray-50 p-3 text-xs dark:bg-robin-gray-800 sm:grid-cols-4 lg:grid-cols-8">
                {([
                  ['Lines read', 'read'],
                  ['Excluded', 'excluded'],
                  ['Masked', 'masked'],
                  ['Truncated', 'truncated'],
                  ['Rate-limited', 'rateLimited'],
                  ['Shipped', 'shipped'],
                  ['Bytes shipped', 'bytesShipped'],
                  ['Read lag', 'readLagMs'],
                ] as const).map(([label, key]) => {
                  const raw = logs.counters?.[key];
                  const value = typeof raw === 'number' ? raw : Number(raw);
                  return <div key={key}>
                    <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
                    <dd className="mt-0.5 font-medium tabular-nums">
                      {key === 'readLagMs' ? (value >= 0 ? `${(value / 1000).toFixed(1)}s` : 'Unavailable') : Number.isFinite(value) ? value.toLocaleString() : 'Unavailable'}
                    </dd>
                  </div>;
                })}
              </dl>
              {Number(logs.counters.rateLimitedCurrent ?? logs.counters.rateLimited ?? 0) > 0 && (
                <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200">
                  The agent dropped lines to stay within this stream&apos;s configured rate limit.
                </p>
              )}
              {(logs.lagCycles ?? 0) >= 3 && (
                <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200">
                  This stream has reported elevated read lag for {logs.lagCycles} consecutive heartbeats.
                </p>
              )}
            </div>
          )}
          {logs.lines.length === 0 ? (
            <div className="text-sm text-gray-500 dark:text-gray-400">No recent log lines.</div>
          ) : (
            <pre ref={logRef} className="h-[calc(100vh-16rem)] min-h-112 overflow-auto rounded-lg bg-gray-950 p-4 text-xs leading-relaxed text-gray-100">
              {logs.lines.join('\n')}
            </pre>
          )}
        </>
      )}

      {!logs && !error && !isLoading && (
        <div className="text-sm text-gray-500 dark:text-gray-400">Select a service to view its logs.</div>
      )}
    </div>
  );
}
