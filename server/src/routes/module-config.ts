/**
 * Settings of installed modules, kept in each module's configuration store.
 *
 * A module that takes its settings from a store reads a table named after its
 * slug (`<slug>_config_store`, hyphens as underscores) with a database role
 * that can only read. These routes are the one place that table is written.
 *
 * - GET    /:slug                                        the table and its rows
 * - POST   /:slug/reload                                 ask the module to read its store now
 * - GET    /:slug/:serviceId/:fileName                   one row
 * - PUT    /:slug/:serviceId/:fileName                   write one row { payload, expectedSha256, reload? }
 * - DELETE /:slug/:serviceId/:fileName                   delete one row { expectedSha256, reload? }
 * - GET    /:slug/:serviceId/:fileName/revisions         what was written, newest first
 * - GET    /:slug/:serviceId/:fileName/revisions/:id     one revision with its document
 *
 * Row `default` is the base and a row under the module's own service ID is
 * merged on top by the module. A write names the hash of the row it replaces
 * (null for a new row) and is refused when the row changed in between. After a
 * write the module is asked to reload; its answer says whether it applied the
 * rows or refused them, and is returned with the write, which stands either way.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, getCurrentAdmin } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/rbac.js';
import { logAudit, AuditActions } from '../middleware/audit.js';
import { logger } from '../logger.js';
import { assertModuleRuntimeAccess, ModuleAccessError } from '../services/modules.js';
import {
  ModuleConfigStoreError,
  assertModuleConfigFile,
  assertModuleConfigOwner,
  assertModuleConfigPayload,
  deleteModuleConfigRow,
  getModuleConfigRevision,
  getModuleConfigRow,
  listModuleConfigRevisions,
  listModuleConfigRows,
  moduleConfigStoreProvisioned,
  moduleConfigStoreTable,
  parseExpectedSha256,
  writeModuleConfigRow,
  type ModuleConfigActor,
} from '../db/queries/module-config-store.js';
import { readModuleBackendResponse, requestModuleBackend } from './module-backends.js';
import { routeParam } from './params.js';

/** Where a module answers the reload request, below its backend URL. */
export const MODULE_CONFIG_RELOAD_PATH = '/api/config/reload';

const router = Router();

export interface ModuleConfigReload {
  /** The module answered the reload request with success. */
  ok: boolean;
  status: number | null;
  /** The module says the rows now in the store are the ones in force. */
  applied: boolean | null;
  /** The module's own report of its store, when it gave one. */
  sync: Record<string, unknown> | null;
  error: string | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function actorOf(req: Request): ModuleConfigActor {
  const admin = getCurrentAdmin(req);
  return { adminId: req.session?.admin?.id ?? req.apiKey?.createdBy ?? null, adminName: admin?.name ?? null };
}

/**
 * Asks the module to read its store now. Never throws: the rows are already
 * written, and a module that is down reads them when it next starts or polls.
 */
async function reloadModule(slug: string, req: Request): Promise<ModuleConfigReload> {
  try {
    const response = await requestModuleBackend(
      slug, req, 'POST', MODULE_CONFIG_RELOAD_PATH, Buffer.from('{}'),
      { 'content-type': 'application/json', 'x-request-id': req.headers['x-request-id'] },
    );
    const text = (await readModuleBackendResponse(response)).toString('utf8');
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    const outer = isObject(parsed) ? parsed : {};
    const body = isObject(outer.data) ? outer.data : outer;
    const sync = isObject(body.sync) ? body.sync : null;
    if (!response.ok) {
      const reason = typeof outer.error === 'string' ? outer.error : typeof body.error === 'string' ? body.error : '';
      return {
        ok: false, status: response.status, applied: null, sync,
        error: `The module did not reload its settings (HTTP ${response.status})${reason ? `: ${reason.slice(0, 300)}` : ''}`,
      };
    }
    const lastError = typeof sync?.lastError === 'string' ? sync.lastError : null;
    return {
      ok: true, status: response.status,
      applied: lastError ? false : typeof body.applied === 'boolean' ? body.applied : null,
      sync, error: lastError,
    };
  } catch (error) {
    const message = error instanceof ModuleAccessError ? error.message : 'The module could not be reached.';
    logger.warn('Module configuration reload failed', { slug, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, status: null, applied: null, sync: null, error: message };
  }
}

function fail(res: Response, next: NextFunction, error: unknown, slug: string): void {
  if (error instanceof ModuleConfigStoreError || error instanceof ModuleAccessError) {
    res.status(error.status).json({ success: false, error: error.message });
    return;
  }
  const code = (error as { code?: string } | null)?.code;
  // undefined_table, insufficient_privilege: the module's provisioning has not
  // created the table, or gave it to a role other than Robin Admin's.
  if (code === '42P01') {
    res.status(409).json({ success: false, error: `The configuration store table of ${slug} does not exist. Run the module's database provisioning first.` });
    return;
  }
  if (code === '42501') {
    res.status(409).json({ success: false, error: `Robin Admin's database role may not use the configuration store table of ${slug}. Run the module's database provisioning again.` });
    return;
  }
  // untranslatable_character, program_limit_exceeded, statement_too_complex: a
  // document PostgreSQL's jsonb does not take, as one nested too deeply.
  if (code === '22P05' || code === '54000' || code === '54001') {
    res.status(400).json({ success: false, error: 'payload cannot be stored as JSON by the database: it is too large, nested too deeply, or holds a character the database does not take.' });
    return;
  }
  next(error);
}

interface Target { slug: string; serviceId: string; fileName: string }

/** The row a request names, once the module is installed and its table is in place. */
async function target(req: Request): Promise<Target> {
  const slug = routeParam(req, 'slug');
  const table = moduleConfigStoreTable(slug);
  const serviceId = assertModuleConfigOwner(routeParam(req, 'serviceId'));
  const fileName = assertModuleConfigFile(routeParam(req, 'fileName'));
  await assertModuleRuntimeAccess(slug);
  if (!(await moduleConfigStoreProvisioned(table))) {
    throw new ModuleConfigStoreError(
      `The configuration store table ${table} does not exist or has another shape. Run the module's database provisioning first.`, 409);
  }
  return { slug, serviceId, fileName };
}

router.use(requireAuth, requireAdmin);

router.get('/:slug', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const table = moduleConfigStoreTable(slug);
    await assertModuleRuntimeAccess(slug);
    const provisioned = await moduleConfigStoreProvisioned(table);
    res.json({
      success: true,
      data: { slug, table, provisioned, rows: provisioned ? await listModuleConfigRows(table) : [] },
    });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.post('/:slug/reload', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    moduleConfigStoreTable(slug);
    await assertModuleRuntimeAccess(slug);
    const reload = await reloadModule(slug, req);
    await logAudit(req, AuditActions.CONFIG_UPDATE, {
      entityType: 'module-config-reload',
      entityId: slug,
      newValues: { ok: reload.ok, status: reload.status, applied: reload.applied, error: reload.error },
    });
    res.json({ success: true, data: { reload } });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.get('/:slug/:serviceId/:fileName', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const { serviceId, fileName } = await target(req);
    const row = await getModuleConfigRow(moduleConfigStoreTable(slug), serviceId, fileName);
    if (!row) {
      res.status(404).json({ success: false, error: 'These settings do not exist.' });
      return;
    }
    res.json({ success: true, data: row });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.put('/:slug/:serviceId/:fileName', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const { serviceId, fileName } = await target(req);
    const body: unknown = req.body;
    if (!isObject(body) || !isObject(body.payload)) {
      res.status(400).json({ success: false, error: 'payload must be a JSON object.' });
      return;
    }
    if (body.reload !== undefined && typeof body.reload !== 'boolean') {
      res.status(400).json({ success: false, error: 'reload must be true or false.' });
      return;
    }
    const expectedSha256 = parseExpectedSha256(body.expectedSha256);
    assertModuleConfigPayload(body.payload);
    const change = await writeModuleConfigRow(slug, serviceId, fileName, body.payload, expectedSha256, actorOf(req));
    await logAudit(req, AuditActions.CONFIG_UPDATE, {
      entityType: 'module-config',
      entityId: `${slug}/${serviceId}/${fileName}`,
      oldValues: { sha256: change.previous?.sha256 ?? null },
      newValues: { sha256: change.current?.sha256, revisionId: change.revisionId },
    });
    logger.info('Module configuration written', { slug, serviceId, fileName, sha256: change.current?.sha256 });
    const reload = body.reload === false ? null : await reloadModule(slug, req);
    res.json({ success: true, data: { ...change.current, revisionId: change.revisionId, reload } });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.delete('/:slug/:serviceId/:fileName', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const { serviceId, fileName } = await target(req);
    const body: unknown = req.body;
    const expectedSha256 = parseExpectedSha256(isObject(body) ? body.expectedSha256 : undefined);
    if (expectedSha256 === null) {
      res.status(400).json({ success: false, error: 'expectedSha256 must be the hash of the row being deleted.' });
      return;
    }
    if (isObject(body) && body.reload !== undefined && typeof body.reload !== 'boolean') {
      res.status(400).json({ success: false, error: 'reload must be true or false.' });
      return;
    }
    const change = await deleteModuleConfigRow(slug, serviceId, fileName, expectedSha256, actorOf(req));
    await logAudit(req, AuditActions.CONFIG_UPDATE, {
      entityType: 'module-config',
      entityId: `${slug}/${serviceId}/${fileName}`,
      oldValues: { sha256: change.previous?.sha256 ?? null },
      newValues: { action: 'delete', revisionId: change.revisionId },
    });
    logger.info('Module configuration deleted', { slug, serviceId, fileName });
    const reload = isObject(body) && body.reload === false ? null : await reloadModule(slug, req);
    res.json({ success: true, data: { serviceId, fileName, revisionId: change.revisionId, reload } });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.get('/:slug/:serviceId/:fileName/revisions', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const { serviceId, fileName } = await target(req);
    const raw = req.query.limit;
    const limit = raw === undefined ? 50 : typeof raw === 'string' && /^[1-9][0-9]{0,2}$/.test(raw) ? Number(raw) : null;
    if (limit === null || limit > 200) {
      res.status(400).json({ success: false, error: 'limit must be a number from 1 to 200.' });
      return;
    }
    res.json({ success: true, data: await listModuleConfigRevisions(slug, serviceId, fileName, limit) });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

router.get('/:slug/:serviceId/:fileName/revisions/:id', async (req, res, next) => {
  const slug = routeParam(req, 'slug');
  try {
    const { serviceId, fileName } = await target(req);
    const id = routeParam(req, 'id');
    if (!/^[1-9][0-9]{0,17}$/.test(id)) {
      res.status(400).json({ success: false, error: 'Invalid revision.' });
      return;
    }
    const revision = await getModuleConfigRevision(slug, serviceId, fileName, id);
    if (!revision) {
      res.status(404).json({ success: false, error: 'This revision does not exist.' });
      return;
    }
    res.json({ success: true, data: revision });
  } catch (error) {
    fail(res, next, error, slug);
  }
});

export default router;
