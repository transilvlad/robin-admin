/**
 * Queue management page.
 */

import { useState, useEffect, useCallback } from 'react';
import { settleAll } from '../utils/settleAll';
import { useRefresh } from '../hooks/useRefresh';
import { useRefreshPreference } from '../hooks/useViewPreference';
import { RefreshControls } from '../components/ui/RefreshControls';
import { Play, Trash2, RotateCcw } from 'lucide-react';
import { queueApi, ApiError } from '../api/client';
import { Table } from '../components/ui/Table';
import { Button } from '../components/ui/Button';
import { BulkActionBar } from '../components/ui/BulkActionBar';
import { SearchInput } from '../components/ui/SearchInput';
import { SegmentedFilter } from '../components/ui/SegmentedFilter';
import { PageHeader } from '../components/ui/PageHeader';
import { useCanEdit } from '../hooks/useAuth';
import { useServices } from '../context/ServiceContext';
import { PageServiceSelector } from '../components/fleet/PageServiceSelector';
import { getProtocolBadgeClass } from '../constants/protocols';
import { appIcons } from '../constants/appIcons';
import { useConfirm } from '../context/ConfirmContext';
import { QueueNodes } from '../components/queue/QueueNodes';
import type { QueueBounceResult, QueueDeleteResult, QueueRetryResult, QueueItem } from '../types';

// State colors for queue items (Robin uses READY/CLAIMED/DEAD)
function getStateStyle(state: string): string {
  const s = state.toLowerCase();
  if (s === 'ready') return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400';
  if (s === 'claimed') return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400';
  if (s === 'dead') return 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400';
  return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300';
}

const STATE_FILTERS = [
  { value: '', label: 'All' },
  { value: 'READY', label: 'Ready' },
  { value: 'CLAIMED', label: 'Claimed' },
  { value: 'DEAD', label: 'Dead' },
] as const;
type StateFilter = typeof STATE_FILTERS[number]['value'];

// The search runs on the server, so wait for typing to pause before querying.
const SEARCH_DEBOUNCE_MS = 300;

const plural = (n: number) => `${n} item${n === 1 ? '' : 's'}`;

const unreadableNote = (uids: string[] | undefined, left: string) => (uids?.length
  ? [`${plural(uids.length)} ${left}: Robin cannot read the stored message`]
  : []);

/** What a retry did. Robin leaves items a worker is delivering. */
function describeRetry(result: QueueRetryResult | undefined): { done: string; problems: string } {
  if (typeof result?.retriedCount !== 'number') return { done: 'Retry requested', problems: '' };
  return {
    done: `Retry of ${plural(result.retriedCount)} requested`,
    problems: [
      ...(result.notReady?.length ? [`${plural(result.notReady.length)} not retried: being delivered or gone`] : []),
      ...unreadableNote(result.unreadable, 'not retried'),
    ].join('. '),
  };
}

/** What a delete did. Robin leaves items a worker is delivering. */
function describeDelete(result: QueueDeleteResult | undefined): { done: string; problems: string } {
  if (!result) return { done: 'Delete requested', problems: '' };
  const notReady = result.notReady ?? [];
  return {
    done: `Deleted ${plural(Number(result.deletedCount) || 0)}`,
    problems: [
      ...(notReady.length ? [`${plural(notReady.length)} not deleted: being delivered`] : []),
      ...unreadableNote(result.unreadable, 'not deleted'),
    ].join('. '),
  };
}

/**
 * What a bounce did. Items another node owns are bounced by the service running that
 * node; those Robin Admin could not send there are named with the reason.
 */
function describeBounce(result: QueueBounceResult | undefined): { done: string; problems: string } {
  if (!result) return { done: 'Bounce requested', problems: '' };
  const forwarded = Object.entries(result.forwarded)
    .map(([serviceId, count]) => `${count} through ${serviceId}`);
  const done = `Bounced ${plural(result.bouncedCount)}${forwarded.length ? ` (${forwarded.join(', ')})` : ''}`;
  const problems: string[] = [];
  const reasons = new Map<string, number>();
  for (const { nodeId, reason } of result.notForwarded) {
    const key = `owned by ${nodeId}: ${reason}`;
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  for (const [reason, count] of reasons) problems.push(`${plural(count)} not bounced, ${reason}`);
  if (result.notReady.length) problems.push(`${plural(result.notReady.length)} not bounced: being delivered, dead or gone`);
  if (result.notNotified.length) problems.push(`${plural(result.notNotified.length)} still queued: the bounce message could not be made`);
  problems.push(...unreadableNote(result.unreadable, 'not bounced'));
  return { done, problems: problems.join('. ') };
}

export function QueuePage() {
  const confirm = useConfirm();
  const canEdit = useCanEdit();
  const { selectedRobinService } = useServices();
  const [items, setItems] = useState<QueueItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('');
  const [stateCounts, setStateCounts] = useState<Record<string, number>>({});
  const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set());
  const [success, setSuccess] = useState('');
  // What the last action left undone; kept until the next action, unlike read errors.
  const [problems, setProblems] = useState('');
  const [readCount, setReadCount] = useState(0);
  const serviceId = selectedRobinService?.serviceId;

  const [refreshSeconds, setRefreshSeconds] = useRefreshPreference('queue', 0);
  const readQueue = useCallback(async (signal: AbortSignal) => {
    setError('');
    try {
      const [response, stats] = await settleAll([
        queueApi.list(page, 50, {
          state: stateFilter || undefined,
          search: search || undefined,
        }, serviceId),
        queueApi.getStats(serviceId).catch(() => null),
      ]);
      if (signal.aborted) return false;
      setReadCount((count) => count + 1);
      setItems(response.data ?? []);
      if (stats) setStateCounts(stats.data?.byState ?? {});
      setTotalPages(response.pagination?.totalPages ?? 1);
      setTotal(response.pagination?.total ?? 0);
      setSelectedItems(new Set());
      if (!stats) {
        setError('Queue counts could not be refreshed.');
        return false;
      }
    } catch (err) {
      if (signal.aborted) return false;
      // The server says why, for example that Robin does not answer or predates the queue API.
      setError(err instanceof ApiError ? err.message : 'Failed to load queue');
      return false;
    } finally {
      if (!signal.aborted) setIsLoading(false);
    }
  }, [page, search, stateFilter, serviceId]);

  useEffect(() => { setIsLoading(true); }, [page, search, stateFilter, serviceId]);
  // Another service's queue: its items must not show under this one if it cannot be read.
  useEffect(() => {
    setItems([]);
    setStateCounts({});
    setTotal(0);
  }, [serviceId]);
  const { refresh: fetchQueue, ...refreshState } = useRefresh(readQueue, { intervalSeconds: refreshSeconds, paused: selectedItems.size > 0 });

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchInput.trim();
      setSearch((current) => {
        if (current !== next) setPage(1);
        return next;
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Runs a queue action, reports its outcome in the banners, and re-lists.
  const runAction = async (label: string, work: () => Promise<{ done: string; problems: string } | void>) => {
    setError('');
    setSuccess('');
    setProblems('');
    try {
      const outcome = await work();
      setSuccess(outcome ? outcome.done : `${label} requested`);
      setProblems(outcome?.problems ?? '');
      await fetchQueue({ afterPending: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `${label} failed`);
    }
  };

  const toggleSelect = (uid: string) => {
    setSelectedItems((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) {
        next.delete(uid);
      } else {
        next.add(uid);
      }
      return next;
    });
  };

  const selectAll = () => {
    if (selectedItems.size === items.length) {
      setSelectedItems(new Set());
    } else {
      setSelectedItems(new Set(items.map((i) => i.uid)));
    }
  };

  const selectedUids = Array.from(selectedItems);

  const handleRetry = (uid: string) => runAction('Retry', async () => describeRetry((await queueApi.retry(uid, serviceId)).data));

  const handleDelete = async (uid: string) => {
    if (!(await confirm('Delete this queue item?'))) return;
    await runAction('Delete', async () => describeDelete((await queueApi.delete(uid, serviceId)).data));
  };

  const handleBounce = async (uid: string) => {
    if (!(await confirm('Bounce this queue item?'))) return;
    await runAction('Bounce', async () => describeBounce((await queueApi.bounce(uid, serviceId)).data));
  };

  const handleBulkRetry = () => runAction(`Retry of ${plural(selectedUids.length)}`, async () => (
    describeRetry((await queueApi.bulkRetry(selectedUids, serviceId)).data)
  ));

  const handleBulkDelete = async () => {
    if (!(await confirm(`Delete ${plural(selectedUids.length)}?`))) return;
    await runAction(`Delete of ${plural(selectedUids.length)}`,
      async () => describeDelete((await queueApi.bulkDelete(selectedUids, serviceId)).data));
  };

  const handleBulkBounce = async () => {
    if (!(await confirm(`Bounce ${plural(selectedUids.length)}?`))) return;
    await runAction(`Bounce of ${plural(selectedUids.length)}`,
      async () => describeBounce((await queueApi.bulkBounce(selectedUids, serviceId)).data));
  };

  // Robin keeps queue times in seconds.
  const formatDate = (epochSeconds: number) => new Date(epochSeconds * 1000).toLocaleString();

  const columns = [
    {
      key: 'select',
      header: (
        <input
          type="checkbox"
          checked={selectedItems.size === items.length && items.length > 0}
          onChange={selectAll}
          className="h-4 w-4 accent-robin-orange"
        />
      ),
      className: 'w-10',
      render: (item: QueueItem) => (
        <input
          type="checkbox"
          checked={selectedItems.has(item.uid)}
          onChange={() => toggleSelect(item.uid)}
          className="h-4 w-4 accent-robin-orange"
        />
      ),
    },
    { key: 'uid', header: 'UID', className: 'font-mono text-xs' },
    { 
      key: 'state', 
      header: 'State',
      render: (item: QueueItem) => (
        <>
          <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${getStateStyle(item.state)}`}>
            {item.state}
          </span>
          {item.unreadable && (
            <span className="ml-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-900/20 dark:text-red-400" title="Robin cannot read this item's stored message">
              Unreadable
            </span>
          )}
        </>
      ),
    },
    { 
      key: 'protocol', 
      header: 'Protocol',
      render: (item: QueueItem) => (
        <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${getProtocolBadgeClass(item.protocol || 'unknown')}`}>
          {item.protocol || '-'}
        </span>
      ),
    },
    {
      key: 'ownerNode',
      header: 'Owner node',
      className: 'font-mono text-xs',
      render: (item: QueueItem) => item.ownerNode ?? <span className="font-sans text-gray-500">–</span>,
    },
    { key: 'retryCount', header: 'Retries' },
    {
      key: 'createdAtEpochSeconds',
      header: 'Created',
      render: (item: QueueItem) => formatDate(item.createdAtEpochSeconds),
    },
    {
      key: 'lastError',
      header: 'Last error',
      className: 'max-w-xs truncate',
      render: (item: QueueItem) => (
        <span className="text-xs text-red-600 dark:text-red-400" title={item.lastError || ''}>
          {item.lastError?.substring(0, 50) || '-'}
        </span>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      className: 'w-32',
      render: (item: QueueItem) =>
        canEdit ? (
          <div className="flex gap-1">
            <button
              onClick={() => handleRetry(item.uid)}
              className="p-1.5 hover:bg-green-100 dark:hover:bg-green-900/20 rounded-sm text-green-600"
              title="Retry"
            >
              <Play className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleBounce(item.uid)}
              className="p-1.5 hover:bg-yellow-100 dark:hover:bg-yellow-900/20 rounded-sm text-yellow-600"
              title="Bounce"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleDelete(item.uid)}
              className="p-1.5 hover:bg-red-100 dark:hover:bg-red-900/20 rounded-sm text-red-600"
              title="Delete"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ) : null,
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={appIcons.queue}
        title="Robin queue"
        description="Inspect, search, retry, bounce, and delete messages currently queued for delivery."
        actions={<PageServiceSelector  capability="queue" />}
      />

      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={searchInput} onChange={setSearchInput} placeholder="Queue or session ID" />
          <SegmentedFilter
            ariaLabel="Queue state"
            options={STATE_FILTERS.map((option) => ({
              ...option,
              count: option.value ? stateCounts[option.value] : undefined,
            }))}
            value={stateFilter}
            onChange={(value) => {
              setStateFilter(value);
              setPage(1);
            }}
          />
          <RefreshControls {...refreshState} intervalSeconds={refreshSeconds} onIntervalChange={setRefreshSeconds} onRefresh={() => void fetchQueue()} />
        </div>

        {canEdit && (
          <BulkActionBar count={selectedUids.length}>
            <Button size="sm" variant="secondary" onClick={() => void handleBulkRetry()}>
              <Play className="h-4 w-4" /> Retry
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void handleBulkBounce()}>
              <RotateCcw className="h-4 w-4" /> Bounce
            </Button>
            <Button size="sm" variant="danger" onClick={() => void handleBulkDelete()}>
              <Trash2 className="h-4 w-4" /> Delete
            </Button>
          </BulkActionBar>
        )}

        {error && <div className="rounded-sm border border-red-200 bg-red-50 p-3 text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">{error}</div>}
        {problems && <div className="rounded-sm border border-red-200 bg-red-50 p-3 text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">{problems}</div>}
        {success && <div className="rounded-sm border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300">{success}</div>}

        <QueueNodes refreshKey={readCount} onChanged={() => void fetchQueue()} />

        <div className="card">
          <Table
            columns={columns}
            data={items}
            keyField="uid"
            isLoading={isLoading}
            emptyMessage={search || stateFilter ? 'No queued messages match the filter' : 'The Robin queue is empty'}
            pagination={{
              page,
              totalPages,
              total,
              onPageChange: setPage,
            }}
          />
        </div>
      </div>
    </div>
  );
}
