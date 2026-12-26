/**
 * Queue management routes.
 * 
 * Everything goes through Robin's client API, so every queue backend shows, not only a
 * MariaDB or PostgreSQL table. A shared queue lists every node's items through any
 * instance; ?serviceId= picks the instance, which defaults to the configured one.
 * 
 * Endpoints:
 * - GET / - List queue items with pagination and filters
 * - GET /stats - Queue counts by state
 * - GET /nodes - Each enabled Robin service's queue node and counts, and rows by owner node
 * - POST /adopt - Give a service another node's rows, or the rows no node owns (admin)
 * - POST /bulk/retry - Retry multiple items (via Robin API)
 * - POST /bulk/bounce - Bounce multiple items (via Robin API)
 * - POST /bulk/delete - Delete multiple items (via Robin API)
 * - GET /:uid - Get queue item details
 * - POST /:uid/retry - Retry single item (via Robin API)
 * - POST /:uid/bounce - Bounce single item (via Robin API; items another node owns are
 *   sent on to the service running that node)
 * - DELETE /:uid - Delete single item (via Robin API)
 *
 * The /bulk routes are registered before /:uid so "bulk" is never read as a uid.
 * 
 * Actions require editor+ role, adoption admin, and views viewer+ role.
 */

import { Router, Request, Response } from 'express';
import {
  retryQueueItem,
  retryQueueItems,
  deleteQueueItem,
  deleteQueueItems,
  adoptQueue,
  getQueueInfo,
  listQueue,
  robinApiFailure,
} from '../services/robin-api.js';
import { bounceAcrossNodes, listQueueNodes, NODE_LIST_FRESH_MS } from '../services/queue-nodes.js';
import { getLatestRobinQueueRows } from '../services/metrics-poller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin, requireEditor, requireViewer } from '../middleware/rbac.js';
import { logAudit, AuditActions } from '../middleware/audit.js';
import { logger } from '../logger.js';
import { routeParam } from './params.js';

const router = Router();

function respondToRobinApiFailure(res: Response, error: unknown): boolean {
  const failure = robinApiFailure(error, 'Robin MTA API is unavailable. Queue actions are not available on this deployment.');
  if (!failure) {
    return false;
  }
  res.status(failure.status).json({ success: false, error: failure.error });
  return true;
}

// All routes require authentication
router.use(requireAuth);

/**
 * GET /api/queue
 * List queue items with pagination and filtering.
 */
router.get('/', requireViewer, async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
    const state = req.query.state as string | undefined;
    const protocol = req.query.protocol as string | undefined;
    const search = req.query.search as string | undefined;
    const serviceId = req.query.serviceId as string | undefined;

    // Robin lists READY and CLAIMED unless asked; "All" includes dead items too.
    const { items, total } = await listQueue({
      page,
      limit,
      state: state || 'READY,CLAIMED,DEAD',
      protocol,
      search,
    }, serviceId);

    res.json({
      success: true,
      data: items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error('Failed to list queue items', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to list queue items',
    });
  }
});

/**
 * GET /api/queue/stats
 * Queue counts by state, from the chosen instance.
 */
router.get('/stats', requireViewer, async (req: Request, res: Response) => {
  try {
    const info = await getQueueInfo(req.query.serviceId as string | undefined);
    const byState = { READY: info.counts.ready, CLAIMED: info.counts.claimed, DEAD: info.counts.dead };
    res.json({
      success: true,
      data: {
        total: byState.READY + byState.CLAIMED + byState.DEAD,
        byState,
        nodeId: info.nodeId ?? null,
        backend: info.backend,
      },
    });
  } catch (error) {
    logger.error('Failed to get queue stats', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to get queue stats',
    });
  }
});

/**
 * GET /api/queue/nodes
 * Each enabled Robin service with its queue node ID, backend and counts, and each
 * service's latest queue rows by owner node from its metrics, which also name nodes no
 * longer running.
 */
router.get('/nodes', requireViewer, async (_req: Request, res: Response) => {
  try {
    const [services, owners] = await Promise.all([
      listQueueNodes(NODE_LIST_FRESH_MS),
      getLatestRobinQueueRows().catch((error) => {
        logger.warn('Failed to read the latest queue rows by owner', { error: (error as Error).message });
        return null;
      }),
    ]);
    res.json({ success: true, data: { services, owners } });
  } catch (error) {
    logger.error('Failed to list queue nodes', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to list queue nodes' });
  }
});

/**
 * POST /api/queue/adopt?serviceId=
 * Give the service the rows another node owns ({ fromNode }), to retire that node, or the
 * rows no node owns ({ unowned: true }), from before node ownership. With dryRun, only
 * report what would be adopted. Robin adopts a row only when its message files are on
 * the receiving node.
 */
router.post('/adopt', requireAdmin, async (req: Request, res: Response) => {
  const serviceId = req.query.serviceId as string | undefined;
  const { fromNode, unowned, dryRun } = req.body ?? {};
  const fromNodeGiven = typeof fromNode === 'string' && fromNode.trim() !== '';
  if (fromNodeGiven === (unowned === true) || (dryRun !== undefined && typeof dryRun !== 'boolean')) {
    res.status(400).json({
      success: false,
      error: 'Give either fromNode or unowned: true, and dryRun as true or false',
    });
    return;
  }
  try {
    const request = fromNodeGiven
      ? { fromNode: (fromNode as string).trim(), dryRun: dryRun === true }
      : { unowned: true as const, dryRun: dryRun === true };
    const result = await adoptQueue(request, serviceId);

    if (!request.dryRun) {
      await logAudit(req, AuditActions.QUEUE_ADOPT, {
        entityType: 'queue',
        entityId: serviceId ?? 'default',
        newValues: { ...request, adoptedCount: result.adoptedCount, missingFiles: result.missingFiles?.length ?? 0,
          notReady: result.notReady?.length ?? 0, unreadable: result.unreadable?.length ?? 0 },
      });
      logger.info('Queue rows adopted', { serviceId, ...request, adoptedCount: result.adoptedCount });
    }

    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Failed to adopt queue rows', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({ success: false, error: 'Failed to adopt queue rows' });
  }
});

/**
 * POST /api/queue/bulk/retry
 * Retry multiple queue items.
 */
router.post('/bulk/retry', requireEditor, async (req: Request, res: Response) => {
  try {
    const { uids } = req.body;
    const serviceId = req.query.serviceId as string | undefined;

    if (!Array.isArray(uids) || uids.length === 0) {
      res.status(400).json({
        success: false,
        error: 'UIDs array is required',
      });
      return;
    }

    const result = await retryQueueItems(uids, serviceId);

    await logAudit(req, AuditActions.QUEUE_BULK_RETRY, {
      entityType: 'queue',
      newValues: { uids, count: uids.length },
    });

    logger.info('Bulk queue retry requested', { count: uids.length, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to bulk retry queue items', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to bulk retry queue items',
    });
  }
});

/**
 * POST /api/queue/bulk/delete
 * Delete multiple queue items.
 */
router.post('/bulk/delete', requireEditor, async (req: Request, res: Response) => {
  try {
    const { uids } = req.body;
    const serviceId = req.query.serviceId as string | undefined;

    if (!Array.isArray(uids) || uids.length === 0) {
      res.status(400).json({
        success: false,
        error: 'UIDs array is required',
      });
      return;
    }

    const result = await deleteQueueItems(uids, serviceId);

    await logAudit(req, AuditActions.QUEUE_BULK_DELETE, {
      entityType: 'queue',
      newValues: { uids, count: uids.length },
    });

    logger.info('Bulk queue delete requested', { count: uids.length, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to bulk delete queue items', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to bulk delete queue items',
    });
  }
});

/**
 * POST /api/queue/bulk/bounce
 * Bounce multiple queue items.
 */
router.post('/bulk/bounce', requireEditor, async (req: Request, res: Response) => {
  try {
    const { uids } = req.body;
    const serviceId = req.query.serviceId as string | undefined;

    if (!Array.isArray(uids) || uids.length === 0) {
      res.status(400).json({
        success: false,
        error: 'UIDs array is required',
      });
      return;
    }

    const result = await bounceAcrossNodes(uids, serviceId);

    await logAudit(req, AuditActions.QUEUE_BULK_BOUNCE, {
      entityType: 'queue',
      newValues: { uids, count: uids.length, bounced: result.bouncedCount, forwarded: result.forwarded,
        notForwarded: result.notForwarded.length, unreadable: result.unreadable.length },
    });

    logger.info('Bulk queue bounce requested', { count: uids.length, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to bulk bounce queue items', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to bulk bounce queue items',
    });
  }
});

/**
 * GET /api/queue/:uid
 * Get queue item by UID.
 */
router.get('/:uid', requireViewer, async (req: Request, res: Response) => {
  try {
    const uid = routeParam(req, 'uid');
    const serviceId = req.query.serviceId as string | undefined;

    // Robin lists by part of a UID; keep only the item with this exact UID.
    const { items } = await listQueue({ search: uid, state: 'READY,CLAIMED,DEAD', limit: 100 }, serviceId);
    const item = items.find((candidate) => candidate.uid === uid);
    if (!item) {
      res.status(404).json({
        success: false,
        error: 'Queue item not found',
      });
      return;
    }

    res.json({
      success: true,
      data: item,
    });
  } catch (error) {
    logger.error('Failed to get queue item', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to get queue item',
    });
  }
});

/**
 * POST /api/queue/:uid/retry
 * Retry a queue item via Robin API.
 */
router.post('/:uid/retry', requireEditor, async (req: Request, res: Response) => {
  try {
    const uid = routeParam(req, 'uid');
    const serviceId = req.query.serviceId as string | undefined;

    const result = await retryQueueItem(uid, serviceId);

    await logAudit(req, AuditActions.QUEUE_RETRY, {
      entityType: 'queue',
      entityId: uid,
    });

    logger.info('Queue item retry requested', { uid, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to retry queue item', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to retry queue item',
    });
  }
});

/**
 * DELETE /api/queue/:uid
 * Delete a queue item via Robin API.
 */
router.delete('/:uid', requireEditor, async (req: Request, res: Response) => {
  try {
    const uid = routeParam(req, 'uid');
    const serviceId = req.query.serviceId as string | undefined;

    const result = await deleteQueueItem(uid, serviceId);

    await logAudit(req, AuditActions.QUEUE_DELETE, {
      entityType: 'queue',
      entityId: uid,
    });

    logger.info('Queue item delete requested', { uid, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to delete queue item', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to delete queue item',
    });
  }
});

/**
 * POST /api/queue/:uid/bounce
 * Bounce a queue item via Robin API.
 */
router.post('/:uid/bounce', requireEditor, async (req: Request, res: Response) => {
  try {
    const uid = routeParam(req, 'uid');
    const serviceId = req.query.serviceId as string | undefined;

    const result = await bounceAcrossNodes([uid], serviceId);

    await logAudit(req, AuditActions.QUEUE_BOUNCE, {
      entityType: 'queue',
      entityId: uid,
      newValues: { bounced: result.bouncedCount, forwarded: result.forwarded, notForwarded: result.notForwarded.length,
        unreadable: result.unreadable.length },
    });

    logger.info('Queue item bounce requested', { uid, serviceId });

    res.json({
      success: true,
      data: result,
    });
  } catch (error) {
    logger.error('Failed to bounce queue item', { error: (error as Error).message });
    if (respondToRobinApiFailure(res, error)) return;
    res.status(500).json({
      success: false,
      error: 'Failed to bounce queue item',
    });
  }
});

export default router;
