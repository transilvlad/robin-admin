/**
 * Which Robin service runs which queue node.
 *
 * Rows of a shared MariaDB or PostgreSQL queue name the node that owns them, and only
 * that node holds their message files, so Robin leaves a bounce of another node's row to
 * that node. These helpers find the node of each enabled Robin service and send such
 * bounces on to it.
 */
import { getEnabledFleetServices } from '../db/queries/fleet-services.js';
import { logger } from '../logger.js';
import { mapWithConcurrency } from './concurrency.js';
import { bounceQueueItems, getQueueInfo, ROBIN_API_CHANGE_TIMEOUT_MS, type RobinQueueInfo } from './robin-api.js';

const INFO_TIMEOUT_MS = 10_000;
const INFO_CONCURRENCY = 8;
const NODE_CACHE_MS = 60_000;
/** Pages showing the nodes refresh often; within this they are shown the last answers. */
export const NODE_LIST_FRESH_MS = 10_000;

export interface QueueNode {
  serviceId: string;
  name: string;
  reachable: boolean;
  error?: string;
  /**
   * Robin's queue.nodeId; null when the instance has none. For a service that does not
   * answer, the node it ran when it last answered, if this server saw it.
   */
  nodeId: string | null;
  /**
   * The queue the instance uses, the same on every node sharing it; null when the
   * instance reports none. For a service that does not answer, as for nodeId.
   */
  queueId: string | null;
  backend: string | null;
  counts: RobinQueueInfo['counts'] | null;
}

export interface RoutedBounceResult {
  bouncedCount: number;
  /** Items being delivered, already dead or missing; bounce them again later. */
  notReady: string[];
  /** Items whose delivery status notification could not be prepared; they stay queued. */
  notNotified: string[];
  /** Items whose stored payload cannot be read; they stay queued. */
  unreadable: string[];
  /** Items bounced by the service running their owner node, counted by service. */
  forwarded: Record<string, number>;
  /** Items left unbounced because their owner node could not be asked. */
  notForwarded: Array<{ uid: string; nodeId: string; reason: string }>;
}

let cache: { askedAt: number; nodes: QueueNode[] } | null = null;
// Requests arriving while the services are being asked wait for those answers.
let asking: Promise<QueueNode[]> | null = null;
// The node and queue each service ran when it last answered, so a stopped node can still
// be matched to its service, to retire it.
const lastKnownNodes = new Map<string, { nodeId: string | null; queueId: string | null }>();

/**
 * The enabled Robin services and the queue node each runs, asked in parallel, or as
 * they answered within maxAgeMs.
 */
export function listQueueNodes(maxAgeMs = 0): Promise<QueueNode[]> {
  if (cache && Date.now() - cache.askedAt < maxAgeMs) return Promise.resolve(cache.nodes);
  asking ??= askQueueNodes().finally(() => { asking = null; });
  return asking;
}

async function askQueueNodes(): Promise<QueueNode[]> {
  const askedAt = Date.now();
  const services = await getEnabledFleetServices('robin');
  const targets = services.length > 0
    ? services.map((service) => ({ serviceId: service.serviceId, name: service.name }))
    : [{ serviceId: 'default', name: 'Robin' }];
  const nodes = await mapWithConcurrency(targets, INFO_CONCURRENCY, async (target): Promise<QueueNode> => {
    try {
      const info = await getQueueInfo(target.serviceId, AbortSignal.timeout(INFO_TIMEOUT_MS));
      const known = { nodeId: info.nodeId ?? null, queueId: info.queueId ?? null };
      lastKnownNodes.set(target.serviceId, known);
      return { ...target, reachable: true, ...known, backend: info.backend, counts: info.counts };
    } catch (error) {
      const known = lastKnownNodes.get(target.serviceId);
      return {
        ...target,
        reachable: false,
        error: (error as Error).message,
        nodeId: known?.nodeId ?? null,
        queueId: known?.queueId ?? null,
        backend: null,
        counts: null,
      };
    }
  });
  cache = { askedAt, nodes };
  return nodes;
}

/**
 * Finds the service running each node of the queue the given service uses, asking the
 * services again at most once when the cache does not know one that answers. Robins on
 * separate queues may name their nodes alike, so a node is looked for on the same queue
 * when both report one.
 */
function nodeFinder(serviceId: string): (nodeId: string) => Promise<QueueNode | null> {
  let asked: Promise<QueueNode[]> | null = null;
  return async (nodeId) => {
    const find = (nodes: QueueNode[]) => {
      const queueId = nodes.find((node) => node.serviceId === serviceId)?.queueId ?? null;
      const candidates = nodes.filter((node) => node.nodeId === nodeId
        && (queueId === null || node.queueId === null || node.queueId === queueId));
      return candidates.find((node) => node.reachable) ?? candidates[0] ?? null;
    };
    const cached = cache && Date.now() - cache.askedAt < NODE_CACHE_MS ? find(cache.nodes) : null;
    if (cached?.reachable) return cached;
    asked ??= listQueueNodes();
    return find(await asked);
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function owners(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/**
 * Bounce through the chosen service, then send each item another node owns to the
 * service running that node. The owner nodes are asked in parallel, and the whole
 * bounce gets the time one change to Robin gets.
 */
export async function bounceAcrossNodes(uids: string[], serviceId?: string): Promise<RoutedBounceResult> {
  const deadline = AbortSignal.timeout(ROBIN_API_CHANGE_TIMEOUT_MS);
  const first = await bounceQueueItems(uids, serviceId, deadline);
  const result: RoutedBounceResult = {
    bouncedCount: Number(first.bouncedCount) || 0,
    notReady: strings(first.notReady),
    notNotified: strings(first.notNotified),
    unreadable: strings(first.unreadable),
    forwarded: {},
    notForwarded: [],
  };

  const serviceForNode = nodeFinder(serviceId ?? 'default');
  const byNode = new Map<string, string[]>();
  for (const [uid, nodeId] of Object.entries(owners(first.otherNode))) {
    byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), uid]);
  }
  const outcomes = await mapWithConcurrency([...byNode], INFO_CONCURRENCY, async ([nodeId, nodeUids]) => {
    const node = await serviceForNode(nodeId);
    const target = node?.serviceId;
    if (!node || !target || !node.reachable || target === (serviceId ?? 'default')) {
      const reason = !node
        ? 'no enabled Robin service runs this node'
        : !node.reachable
          ? `${node.name}, which ran this node, does not answer`
          : 'its service named the same node as this one';
      return { nodeId, nodeUids, reason };
    }
    try {
      return { nodeId, nodeUids, target, forwarded: await bounceQueueItems(nodeUids, target, deadline) };
    } catch (error) {
      logger.warn('Queue bounce not forwarded to the owning node', { nodeId, serviceId: target, error: (error as Error).message });
      return { nodeId, nodeUids, reason: (error as Error).message };
    }
  });
  // Merged in node order, whichever node answered first.
  for (const outcome of outcomes) {
    if (!outcome.forwarded) {
      result.notForwarded.push(...outcome.nodeUids.map((uid) => ({ uid, nodeId: outcome.nodeId, reason: outcome.reason! })));
      continue;
    }
    const { forwarded, target } = outcome;
    const bounced = Number(forwarded.bouncedCount) || 0;
    result.bouncedCount += bounced;
    result.forwarded[target] = (result.forwarded[target] ?? 0) + bounced;
    result.notReady.push(...strings(forwarded.notReady));
    result.notNotified.push(...strings(forwarded.notNotified));
    result.unreadable.push(...strings(forwarded.unreadable));
    // Owned by yet another node by now, for example after an adoption.
    for (const [uid, owner] of Object.entries(owners(forwarded.otherNode))) {
      result.notForwarded.push({ uid, nodeId: owner, reason: `its owner changed while it was sent to ${target}` });
    }
  }
  return result;
}

/** Test hook: forget the node lookup. */
export function clearQueueNodeCache(): void {
  cache = null;
  asking = null;
  lastKnownNodes.clear();
}
