import { RefreshCw } from 'lucide-react';
import { REFRESH_OPTIONS } from '../../utils/telemetry';

interface RefreshControlsProps {
  intervalSeconds: number;
  onIntervalChange: (seconds: number) => void;
  onRefresh: () => void;
  refreshing?: boolean;
  lastUpdated?: Date | null;
  failed?: boolean;
  paused?: boolean;
  pauseReason?: string;
}

export function RefreshControls({
  intervalSeconds, onIntervalChange, onRefresh, refreshing = false,
  lastUpdated, failed, paused, pauseReason,
}: RefreshControlsProps) {
  const updated = lastUpdated?.toLocaleTimeString();
  const status = refreshing ? 'Refreshing…'
    : failed ? `Refresh failed${updated ? ` · last updated ${updated}` : ''}`
    : paused && intervalSeconds ? 'Auto refresh paused'
    : updated ? `Updated ${updated}` : '';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        className="input w-auto py-1.5 text-sm"
        value={intervalSeconds}
        onChange={event => onIntervalChange(Number(event.target.value))}
        aria-label="Auto refresh"
        title={paused ? pauseReason ?? 'Auto refresh paused' : 'Auto refresh'}
      >
        {REFRESH_OPTIONS.map(option => (
          <option key={option.value} value={option.value}>
            {option.value ? `Every ${option.label}` : 'Refresh off'}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn btn-secondary px-3 py-1.5 text-sm"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label="Refresh now"
        title="Refresh now"
      >
        <RefreshCw aria-hidden="true" className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
      </button>
      <span className="text-xs text-gray-500 dark:text-gray-400" aria-label="Refresh status">
        {status}
      </span>
    </div>
  );
}
