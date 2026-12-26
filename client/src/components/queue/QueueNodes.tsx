/**
 * The queue's nodes: which Robin service runs each node, the rows each owns, and the
 * admin actions that move rows between nodes.
 *
 * Rows of a shared MariaDB or PostgreSQL queue are owned by the node holding their
 * message files. Rows from before node ownership have no owner and go to one node
 * before a second joins; a retired node's rows go to a node that has its files.
 *
 * Robins report the ID of the queue they use, the same on every node sharing it, so the
 * nodes of separate queues are listed apart and rows move only within a queue.
 */

import { useCallback, useEffect, useState } from 'react';
import { queueApi, fleetServicesApi, ApiError } from '../../api/client';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { Spinner } from '../ui/Spinner';
import { useIsAdmin } from '../../hooks/useAuth';
import type { QueueAdoptResult, QueueNode, QueueNodeRows, QueueNodes as QueueNodesData } from '../../types';

// Robin's robin_queue_rows names rows no node owns "none".
const UNOWNED = 'none';

const plural = (n: number, word = 'row') => `${n} ${word}${n === 1 ? '' : 's'}`;
const stay = (n: number) => `${plural(n)} ${n === 1 ? 'stays' : 'stay'}`;

const total = (rows: QueueNodeRows | null) => (rows ? rows.ready + rows.claimed + rows.dead : 0);

interface NodeRow {
  nodeId: string | null;
  service: QueueNode | null;
  rows: QueueNodeRows | null;
}

/**
 * The services and the owner nodes they do not run, rows no node owns last. A service's
 * own report covers its queue, so a node it leaves out owns no rows; other nodes' rows
 * come from the newest report that names them.
 */
function nodeRows(data: QueueNodesData): NodeRow[] {
  const reports = (data.owners ?? []).map((report) => ({ serviceId: report.serviceId, rows: new Map(Object.entries(report.rows)) }));
  const named = (nodeId: string) => reports.find((report) => report.rows.has(nodeId))?.rows.get(nodeId) ?? null;
  const rows: NodeRow[] = data.services.map((service) => {
    const own = reports.find((report) => report.serviceId === service.serviceId);
    return {
      nodeId: service.nodeId,
      service,
      rows: !service.nodeId ? null
        : own ? own.rows.get(service.nodeId) ?? { ready: 0, claimed: 0, dead: 0 }
        : named(service.nodeId),
    };
  });
  // Robin reports a node left with no rows at zero once; only nodes with rows matter here.
  const listed = new Set<string | null>([...data.services.map((service) => service.nodeId), UNOWNED]);
  for (const report of reports) {
    for (const [nodeId, counts] of report.rows) {
      if (listed.has(nodeId)) continue;
      listed.add(nodeId);
      if (total(counts) > 0) rows.push({ nodeId, service: null, rows: counts });
    }
  }
  const unowned = named(UNOWNED);
  if (total(unowned) > 0) rows.push({ nodeId: UNOWNED, service: null, rows: unowned });
  return rows;
}

/** The services and row reports of one queue. */
interface QueueGroup {
  /** Null for Robins that report no queue ID: older ones, or ones that cannot read it. */
  queueId: string | null;
  data: QueueNodesData;
}

/**
 * The services and reports of each queue. A report without a queue ID is of its service's
 * queue; Robins that report none at all are taken as one queue, as before queue IDs.
 */
function queueGroups(data: QueueNodesData): QueueGroup[] {
  const groups = new Map<string | null, QueueGroup>();
  const group = (queueId: string | null) => {
    let found = groups.get(queueId);
    if (!found) {
      found = { queueId, data: { services: [], owners: data.owners ? [] : null } };
      groups.set(queueId, found);
    }
    return found;
  };
  const serviceQueue = new Map(data.services.map((service) => [service.serviceId, service.queueId ?? null]));
  for (const service of data.services) group(service.queueId ?? null).data.services.push(service);
  for (const report of data.owners ?? []) {
    group(report.queueId ?? serviceQueue.get(report.serviceId) ?? null).data.owners?.push(report);
  }
  return [...groups.values()];
}

type AdoptSource = { kind: 'unowned' } | { kind: 'node'; nodeId: string; service: QueueNode | null };

const adoptFrom = (source: AdoptSource) => (source.kind === 'unowned' ? { unowned: true as const } : { fromNode: source.nodeId });

interface QueueNodesProps {
  /** Changes whenever the queue page re-reads the queue. */
  refreshKey: number;
  /** Called after rows moved, so the queue page re-reads them. */
  onChanged: () => void;
}

export function QueueNodes({ refreshKey, onChanged }: QueueNodesProps) {
  const isAdmin = useIsAdmin();
  const [data, setData] = useState<QueueNodesData | null>(null);
  const [error, setError] = useState('');
  const [adopting, setAdopting] = useState<{ source: AdoptSource; receivers: QueueNode[] } | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    queueApi.nodes()
      .then((response) => {
        if (cancelled) return;
        setData(response.data ?? null);
        setError('');
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Failed to load the queue nodes');
      });
    return () => { cancelled = true; };
  }, [refreshKey, reload]);

  const handleAdopted = useCallback(() => {
    setReload((value) => value + 1);
    onChanged();
  }, [onChanged]);

  const errorBanner = error
    ? <div className="rounded-sm border border-red-200 bg-red-50 p-3 text-sm text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">{error}</div>
    : null;
  // A failed reload keeps the last nodes on screen, and an open dialog with them.
  if (!data) return errorBanner;

  // Nodes matter only once a service runs one or rows name one.
  const queues = queueGroups(data)
    .map((group) => ({ ...group, rows: nodeRows(group.data) }))
    .filter((group) => group.rows.some((row) => row.nodeId && row.nodeId !== UNOWNED));
  if (queues.length === 0) return null;

  const reports = queues.flatMap((group) => group.data.owners ?? []);

  return (
    <div className="card p-4">
      {errorBanner && <div className="mb-3">{errorBanner}</div>}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Queue nodes</h2>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {reports.length
            ? `Rows by owner as of ${new Date(Math.min(...reports.map((report) => Date.parse(report.observedAt)))).toLocaleTimeString()}`
            : 'No recent row counts: Robin reports them in its metrics during housekeeping'}
        </p>
      </div>
      {queues.map((group) => (
        <QueueTable
          key={group.queueId ?? ''}
          group={group}
          rows={group.rows}
          titled={queues.length > 1}
          isAdmin={isAdmin}
          onAdopt={(source) => setAdopting({
            source,
            receivers: group.data.services.filter((service) => service.reachable && service.nodeId
              && (source.kind === 'unowned' || service.nodeId !== source.nodeId)),
          })}
        />
      ))}
      {adopting && (
        <AdoptDialog
          source={adopting.source}
          receivers={adopting.receivers}
          onClose={() => setAdopting(null)}
          onAdopted={handleAdopted}
        />
      )}
    </div>
  );
}

interface QueueTableProps {
  group: QueueGroup;
  rows: NodeRow[];
  /** Whether other queues are listed too, so this one needs its name. */
  titled: boolean;
  isAdmin: boolean;
  onAdopt: (source: AdoptSource) => void;
}

function QueueTable({ group, rows, titled, isAdmin, onAdopt }: QueueTableProps) {
  // On a queue other nodes own rows of, a Robin without a node ID queues rows no node
  // owns, which any node may claim though their message files are only on it.
  const unnamed = group.queueId ? group.data.services.filter((service) => !service.nodeId) : [];
  return (
    <div className="mt-3">
      {titled && (
        <h3 className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
          {group.queueId
            ? <>Queue <span className="font-mono" title={group.queueId}>{group.queueId.slice(0, 8)}</span></>
            : 'Robins reporting no queue ID'}
          {' · '}
          {group.data.services.map((service) => service.name).join(', ')}
        </h3>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-gray-50 dark:bg-gray-800">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-400">Node</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-400">Service</th>
              <th className="px-3 py-2 text-right text-xs font-medium text-gray-500 dark:text-gray-400">Ready</th>
              <th className="px-3 py-2 text-right text-xs font-medium text-gray-500 dark:text-gray-400">Claimed</th>
              <th className="px-3 py-2 text-right text-xs font-medium text-gray-500 dark:text-gray-400">Dead</th>
              {isAdmin && <th className="px-3 py-2 text-right text-xs font-medium text-gray-500 dark:text-gray-400">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {rows.map((row) => {
              const unowned = row.nodeId === UNOWNED;
              const stopped = !unowned && row.nodeId !== null && !row.service?.reachable;
              return (
                <tr key={`${row.nodeId ?? ''}:${row.service?.serviceId ?? ''}`}>
                  <td className="px-3 py-2 font-mono text-xs">
                    {unowned ? <span className="font-sans italic">No owner</span> : row.nodeId ?? <span className="font-sans text-gray-500">No node ID</span>}
                  </td>
                  <td className="px-3 py-2">
                    {row.service ? (
                      <>
                        {row.service.name}
                        {!row.service.reachable && (
                          <span className="ml-2 text-xs text-red-600 dark:text-red-400" title={row.service.error}>not answering</span>
                        )}
                      </>
                    ) : unowned ? '' : <span className="text-xs text-gray-500">No enabled service runs it</span>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{row.rows?.ready ?? '–'}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{row.rows?.claimed ?? '–'}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{row.rows?.dead ?? '–'}</td>
                  {isAdmin && (
                    <td className="px-3 py-2 text-right">
                      {unowned && total(row.rows) > 0 && (
                        <Button size="sm" variant="secondary" onClick={() => onAdopt({ kind: 'unowned' })}>Adopt</Button>
                      )}
                      {stopped && row.nodeId && total(row.rows) > 0 && (
                        <Button size="sm" variant="secondary" onClick={() => onAdopt({ kind: 'node', nodeId: row.nodeId!, service: row.service })}>
                          Retire
                        </Button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {unnamed.map((service) => (
        <p key={service.serviceId} className="mt-2 text-xs text-amber-700 dark:text-amber-400">
          {service.name} has no queue node ID, though other nodes share its queue: the rows it queues have no owner, so
          other nodes may claim them while their message files are only on it. Set queue.nodeId on {service.name} and
          restart it, then adopt the rows no node owns into it.
        </p>
      ))}
    </div>
  );
}

interface AdoptDialogProps {
  source: AdoptSource;
  receivers: QueueNode[];
  onClose: () => void;
  onAdopted: () => void;
}

function describeLeftovers(result: QueueAdoptResult, receiver: QueueNode): string[] {
  const notes: string[] = [];
  if (result.missingFiles.length > 0) {
    notes.push(`${stay(result.missingFiles.length)}: their message files are not on ${receiver.name}. `
      + "Copy the retired node's queue folder to the same path there, then adopt again.");
  }
  if (result.notReady.length > 0) {
    notes.push(`${stay(result.notReady.length)} while a live claim holds them; adopt again once it expires.`);
  }
  if (result.unreadable?.length) {
    notes.push(`${stay(result.unreadable.length)}: Robin cannot read their stored messages.`);
  }
  return notes;
}

function AdoptDialog({ source, receivers, onClose, onAdopted }: AdoptDialogProps) {
  const [receiverId, setReceiverId] = useState(receivers[0]?.serviceId ?? '');
  const [preview, setPreview] = useState<QueueAdoptResult | null>(null);
  const [result, setResult] = useState<QueueAdoptResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [disabled, setDisabled] = useState(false);

  const receiver = receivers.find((service) => service.serviceId === receiverId) ?? null;
  const fromLabel = source.kind === 'unowned' ? 'that no node owns' : `from ${source.nodeId}`;

  // Ask the receiving node what it would take; a dry run changes nothing.
  useEffect(() => {
    if (!receiverId) return undefined;
    let cancelled = false;
    setPreview(null);
    setError('');
    queueApi.adopt(receiverId, adoptFrom(source), true)
      .then((response) => { if (!cancelled) setPreview(response.data ?? null); })
      .catch((err) => { if (!cancelled) setError(err instanceof ApiError ? err.message : 'The receiving node could not be asked'); });
    return () => { cancelled = true; };
  }, [receiverId, source]);

  const adopt = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await queueApi.adopt(receiverId, adoptFrom(source), false);
      setResult(response.data ?? null);
      onAdopted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Adoption failed');
    } finally {
      setBusy(false);
    }
  };

  const disableRetired = async (service: QueueNode) => {
    setBusy(true);
    setError('');
    try {
      await fleetServicesApi.update(service.serviceId, { enabled: false });
      setDisabled(true);
      onAdopted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to disable ${service.name}`);
    } finally {
      setBusy(false);
    }
  };

  const retired = source.kind === 'node' ? source.service : null;
  const done = result && result.missingFiles.length === 0 && result.notReady.length === 0 && !result.unreadable?.length;

  return (
    <Modal isOpen onClose={onClose} title={source.kind === 'unowned' ? 'Adopt rows no node owns' : `Retire ${source.nodeId}`}>
      <div className="space-y-4 text-sm">
        {source.kind === 'unowned' ? (
          <p>Give the rows from before node ownership to the node that holds their message files, before a second node joins.</p>
        ) : (
          <p>
            Give {source.nodeId}&apos;s rows to a node that holds their message files. Stop {source.nodeId} first and copy its
            queue folder to the same path on the receiving node.
          </p>
        )}

        {receivers.length === 0 ? (
          <p className="text-red-600 dark:text-red-400">No Robin service with a queue node ID answers to take the rows.</p>
        ) : (
          <div>
            <label className="mb-1 block text-sm font-medium" htmlFor="queue-adopt-receiver">Receiving node</label>
            <select
              id="queue-adopt-receiver"
              className="input w-full"
              value={receiverId}
              disabled={busy || result !== null}
              onChange={(e) => setReceiverId(e.target.value)}
            >
              {receivers.map((service) => (
                <option key={service.serviceId} value={service.serviceId}>{service.name} ({service.nodeId})</option>
              ))}
            </select>
          </div>
        )}

        {error && <div className="rounded-sm border border-red-200 bg-red-50 p-3 text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400">{error}</div>}

        {receiver && !result && !error && (preview ? (
          <div className="space-y-1">
            <p>{receiver.name} would take {plural(preview.adoptedCount)} {fromLabel}.</p>
            {describeLeftovers(preview, receiver).map((note) => <p key={note} className="text-amber-700 dark:text-amber-400">{note}</p>)}
          </div>
        ) : (
          <div className="flex items-center gap-2 text-gray-500"><Spinner size="sm" /> Asking {receiver.name}…</div>
        ))}

        {receiver && result && (
          <div className="space-y-1">
            <p className="text-green-700 dark:text-green-300">{receiver.name} took {plural(result.adoptedCount)}.</p>
            {describeLeftovers(result, receiver).map((note) => <p key={note} className="text-amber-700 dark:text-amber-400">{note}</p>)}
          </div>
        )}

        {done && retired && (disabled ? (
          <p className="text-green-700 dark:text-green-300">{retired.name} is disabled in Robin Admin.</p>
        ) : (
          <p>
            Nothing is left with {retired.name}. Disable it so Robin Admin stops polling it and sending it queue
            actions; it stays registered and can be enabled again.
          </p>
        ))}

        <div className="flex justify-end gap-2">
          {done && retired && !disabled && (
            <Button variant="secondary" disabled={busy} onClick={() => void disableRetired(retired)}>Disable {retired.name}</Button>
          )}
          {!result && receiver && (
            <Button disabled={busy || !preview || preview.adoptedCount === 0} onClick={() => void adopt()}>
              Adopt {preview ? plural(preview.adoptedCount) : 'rows'}
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}
