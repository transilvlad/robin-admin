/**
 * Admin management routes.
 */

import { Router, Request, Response } from 'express';
import type { PoolClient } from 'pg';
import {
  getAllAdmins,
  getAdminById,
  createAdmin,
  updateAdmin,
  deleteAdmin,
  countAdminsByRole,
  invalidateAdminSessions,
} from '../db/queries/admins.js';
import { hashAdminPassword, validatePasswordStrength } from '../services/password.js';
import { requireAuth } from '../middleware/auth.js';
import { parseList, validateCidrOrIp } from '../middleware/security.js';
import { hasRole, requireAdmin } from '../middleware/rbac.js';
import { logAudit, transactionAudit, AuditActions, type AuditContext } from '../middleware/audit.js';
import { logger } from '../logger.js';
import type { Admin, AdminRole } from '../types/index.js';
import { routeParam } from './params.js';
import { listUsableApiKeyNames } from '../db/queries/security.js';
import { grantApprovalBypass } from '../db/queries/approvals.js';

const router = Router();

function parseAndValidateAllowedCidrs(raw: unknown): { ok: true; value: string[] } | { ok: false } {
  const allowedCidrs = parseList(raw as string | string[] | undefined);
  if (!allowedCidrs.every(validateCidrOrIp)) {
    return { ok: false };
  }
  return { ok: true, value: allowedCidrs };
}

// All admin routes require authentication and admin role
router.use(requireAuth);
router.use(requireAdmin);

/**
 * GET /api/admins
 * List all admins.
 */
router.get('/', async (_req: Request, res: Response) => {
  try {
    const admins = await getAllAdmins();
    res.json({
      success: true,
      data: admins,
    });
  } catch (error) {
    logger.error('Failed to list admins', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to list admins',
    });
  }
});

/**
 * GET /api/admins/:id
 * Get admin by ID.
 */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (isNaN(id)) {
      res.status(400).json({
        success: false,
        error: 'Invalid admin ID',
      });
      return;
    }

    const admin = await getAdminById(id);
    if (!admin) {
      res.status(404).json({
        success: false,
        error: 'Admin not found',
      });
      return;
    }

    res.json({
      success: true,
      data: admin,
    });
  } catch (error) {
    logger.error('Failed to get admin', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to get admin',
    });
  }
});

/**
 * POST /api/admins
 * Create a new admin.
 */
router.post('/', async (req: Request, res: Response) => {
  try {
    const { name, email, password, role, disabled, allowedCidrs } = req.body;

    // Validate required fields
    if (!name || !email || !password || !role) {
      res.status(400).json({
        success: false,
        error: 'Name, email, password, and role are required',
      });
      return;
    }

    if (!String(name).trim()) {
      res.status(400).json({
        success: false,
        error: 'Name is required',
      });
      return;
    }

    if (disabled !== undefined && typeof disabled !== 'boolean') {
      res.status(400).json({
        success: false,
        error: 'Disabled must be a boolean value',
      });
      return;
    }

    const parsedAllowedCidrs = parseAndValidateAllowedCidrs(allowedCidrs);
    if (!parsedAllowedCidrs.ok) {
      res.status(400).json({
        success: false,
        error: 'Allowed CIDRs must contain valid IP or CIDR entries',
      });
      return;
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      res.status(400).json({
        success: false,
        error: 'Invalid email format',
      });
      return;
    }

    // Validate role
    const validRoles: AdminRole[] = ['viewer', 'editor', 'admin'];
    if (!validRoles.includes(role)) {
      res.status(400).json({
        success: false,
        error: 'Invalid role. Must be viewer, editor, or admin.',
      });
      return;
    }

    // Validate password strength
    const passwordValidation = validatePasswordStrength(password);
    if (!passwordValidation.valid) {
      res.status(400).json({
        success: false,
        error: 'Password does not meet requirements',
        details: passwordValidation.errors,
      });
      return;
    }

    // Hash password and create admin
    const passwordHash = await hashAdminPassword(password);
    const audit = await transactionAudit(req);
    const admin = await createAdmin(name, email, passwordHash, role, parsedAllowedCidrs.value, disabled === true,
      (client, created) => audit(client, AuditActions.ADMIN_CREATE, {
        entityType: 'admin',
        entityId: created.id.toString(),
        newValues: { name: created.name, email: created.email, role: created.role, allowedCidrs: created.allowedCidrs, disabled: created.disabled },
      }));

    logger.info('Admin created', { email: admin.email, role: admin.role });

    res.status(201).json({
      success: true,
      data: admin,
    });
  } catch (error) {
    logger.error('Failed to create admin', { error: (error as Error).message });

    if ((error as Error).message.includes('duplicate key')) {
      res.status(400).json({
        success: false,
        error: 'An admin with this email already exists',
      });
      return;
    }

    res.status(500).json({
      success: false,
      error: 'Failed to create admin',
    });
  }
});

/**
 * PUT /api/admins/:id
 * Update an admin.
 */
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (isNaN(id)) {
      res.status(400).json({
        success: false,
        error: 'Invalid admin ID',
      });
      return;
    }

    const oldAdmin = await getAdminById(id);
    if (!oldAdmin) {
      res.status(404).json({
        success: false,
        error: 'Admin not found',
      });
      return;
    }

    const { name, email, password, role, disabled, allowedCidrs } = req.body;
    const updates: {
      name?: string;
      email?: string;
      passwordHash?: string;
      role?: AdminRole;
      allowedCidrs?: string[];
      disabled?: boolean;
    } = {};

    if (name !== undefined) {
      if (!String(name).trim()) {
        res.status(400).json({
          success: false,
          error: 'Name is required',
        });
        return;
      }
      updates.name = name;
    }

    if (disabled !== undefined && typeof disabled !== 'boolean') {
      res.status(400).json({
        success: false,
        error: 'Disabled must be a boolean value',
      });
      return;
    }

    // Validate and set email
    if (email !== undefined) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        res.status(400).json({
          success: false,
          error: 'Invalid email format',
        });
        return;
      }
      updates.email = email;
    }

    // Validate and set role
    if (role !== undefined) {
      const validRoles: AdminRole[] = ['viewer', 'editor', 'admin'];
      if (!validRoles.includes(role)) {
        res.status(400).json({
          success: false,
          error: 'Invalid role. Must be viewer, editor, or admin.',
        });
        return;
      }

      // Prevent removing the last admin role
      if (oldAdmin.role === 'admin' && role !== 'admin') {
        const adminCount = await countAdminsByRole('admin');
        if (adminCount <= 1) {
          res.status(400).json({
            success: false,
            error: 'Cannot remove the last admin. Promote another user first.',
          });
          return;
        }
      }

      updates.role = role;
    }

    // Validate and set password
    if (password !== undefined) {
      const passwordValidation = validatePasswordStrength(password);
      if (!passwordValidation.valid) {
        res.status(400).json({
          success: false,
          error: 'Password does not meet requirements',
          details: passwordValidation.errors,
        });
        return;
      }
      updates.passwordHash = await hashAdminPassword(password);
    }

    if (allowedCidrs !== undefined) {
      const parsedAllowedCidrs = parseAndValidateAllowedCidrs(allowedCidrs);
      if (!parsedAllowedCidrs.ok) {
        res.status(400).json({
          success: false,
          error: 'Allowed CIDRs must contain valid IP or CIDR entries',
        });
        return;
      }
      updates.allowedCidrs = parsedAllowedCidrs.value;
    }

    // Set disabled status
    if (disabled !== undefined) {
      if (req.session.admin?.id === id && disabled) {
        res.status(400).json({
          success: false,
          error: 'Cannot disable your own account',
        });
        return;
      }

      // Prevent disabling the last enabled admin
      if (!oldAdmin.disabled && disabled && oldAdmin.role === 'admin') {
        const adminCount = await countAdminsByRole('admin');
        if (adminCount <= 1) {
          res.status(400).json({
            success: false,
            error: 'Cannot disable the last enabled admin.',
          });
          return;
        }
      }
      updates.disabled = disabled;
    }

    const disabling = updates.disabled === true && !oldAdmin.disabled;
    const demoted = updates.role !== undefined && !hasRole(updates.role, oldAdmin.role);
    const sameCidrs = updates.allowedCidrs?.join() === oldAdmin.allowedCidrs.join();
    // Disabling or demoting an account, and nothing that could give access with it.
    const onlyRemovesAccess = (disabling || demoted)
      && updates.passwordHash === undefined
      && !(updates.disabled === false && oldAdmin.disabled)
      && (updates.role === undefined || hasRole(oldAdmin.role, updates.role))
      && (updates.email === undefined || updates.email.toLowerCase() === oldAdmin.email)
      && (updates.allowedCidrs === undefined || sameCidrs);

    let stoppedApiKeys: string[] = [];
    let limitedApiKeys: string[] = [];
    // What comes with the change; in its transaction when a client is given, which may run it again.
    const complete = async (updated: Admin | null, write: (entry: AuditContext) => Promise<void>, client?: PoolClient) => {
      stoppedApiKeys = [];
      limitedApiKeys = [];
      // A stolen or otherwise-stale session shouldn't survive the account being
      // disabled or given a new password. Keep the current
      // session alive if an admin is editing their own record this way.
      if (updates.disabled === true || updates.passwordHash !== undefined) {
        const exceptSid = req.session.admin?.id === id ? req.sessionID : undefined;
        await invalidateAdminSessions(id, exceptSid, client);
      }

      if (disabling) stoppedApiKeys = await listUsableApiKeyNames(id, client);
      if (demoted && !updated?.disabled) limitedApiKeys = await listUsableApiKeyNames(id, client);

      await write({
        entityType: 'admin',
        entityId: id.toString(),
        oldValues: { name: oldAdmin.name, email: oldAdmin.email, role: oldAdmin.role, allowedCidrs: oldAdmin.allowedCidrs, disabled: oldAdmin.disabled },
        newValues: {
          name: updated?.name, email: updated?.email, role: updated?.role, allowedCidrs: updated?.allowedCidrs, disabled: updated?.disabled,
          ...(updates.passwordHash !== undefined && { passwordChanged: true }),
          ...(stoppedApiKeys.length > 0 && { stoppedKeys: stoppedApiKeys }),
          ...(limitedApiKeys.length > 0 && { limitedKeys: limitedApiKeys }),
        },
      });
    };

    let admin: Admin | null;
    if (onlyRemovesAccess) {
      // The form sends every field. Writing back one that was not changed here could undo what another
      // admin changed since oldAdmin was read, such as disabling the account.
      admin = await updateAdmin(id, {
        ...(updates.name?.trim() !== oldAdmin.name && { name: updates.name }),
        ...(updates.role !== oldAdmin.role && { role: updates.role }),
        ...(updates.disabled === true && { disabled: true }),
      });
      await complete(admin, (entry) => logAudit(req, AuditActions.ADMIN_UPDATE, entry));
    } else {
      const audit = await transactionAudit(req);
      admin = await updateAdmin(id, updates, (client, updated) =>
        complete(updated, (entry) => audit(client, AuditActions.ADMIN_UPDATE, entry), client));
    }

    if (req.session.admin?.id === id && admin) {
      req.session.admin = {
        id: admin.id,
        uid: admin.uid,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        allowedCidrs: admin.allowedCidrs,
      };
    }

    res.json({
      success: true,
      data: admin,
      ...(updates.disabled === true && { affectedApiKeys: stoppedApiKeys }),
      ...(stoppedApiKeys.length > 0 && {
        message: `API keys they created stop working while the account is disabled: ${stoppedApiKeys.join(', ')}`,
      }),
      ...(demoted && { limitedApiKeys }),
      ...(limitedApiKeys.length > 0 && {
        message: `API keys they created are limited to what a user with the ${updates.role} role may do: ${limitedApiKeys.join(', ')}`,
      }),
    });
  } catch (error) {
    if ((error as Error).name === 'LastAdminError') {
      res.status(400).json({ success: false, error: (error as Error).message });
      return;
    }
    logger.error('Failed to update admin', { error: (error as Error).message });

    if ((error as Error).message.includes('duplicate key')) {
      res.status(400).json({
        success: false,
        error: 'An admin with this email already exists',
      });
      return;
    }

    res.status(500).json({
      success: false,
      error: 'Failed to update admin',
    });
  }
});

/**
 * DELETE /api/admins/:id
 * Delete an admin.
 */
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (isNaN(id)) {
      res.status(400).json({
        success: false,
        error: 'Invalid admin ID',
      });
      return;
    }

    // Prevent self-deletion
    if (req.session.admin?.id === id) {
      res.status(400).json({
        success: false,
        error: 'Cannot delete your own account',
      });
      return;
    }

    const admin = await getAdminById(id);
    if (!admin) {
      res.status(404).json({
        success: false,
        error: 'Admin not found',
      });
      return;
    }

    // Prevent deleting the last admin
    if (admin.role === 'admin') {
      const adminCount = await countAdminsByRole('admin');
      if (adminCount <= 1) {
        res.status(400).json({
          success: false,
          error: 'Cannot delete the last admin',
        });
        return;
      }
    }

    const { revokedApiKeys } = await deleteAdmin(id);
    await invalidateAdminSessions(id);

    // Audit log
    await logAudit(req, AuditActions.ADMIN_DELETE, {
      entityType: 'admin',
      entityId: id.toString(),
      oldValues: { email: admin.email, role: admin.role },
      newValues: revokedApiKeys.length > 0 ? { revokedKeys: revokedApiKeys } : undefined,
    });

    logger.info('Admin deleted', { id, email: admin.email, revokedApiKeys: revokedApiKeys.length });

    res.json({
      success: true,
      message: revokedApiKeys.length > 0
        ? `Admin deleted. API keys they created were revoked: ${revokedApiKeys.join(', ')}`
        : 'Admin deleted successfully',
      affectedApiKeys: revokedApiKeys,
    });
  } catch (error) {
    if ((error as Error).name === 'LastAdminError') {
      res.status(400).json({ success: false, error: (error as Error).message });
      return;
    }
    logger.error('Failed to delete admin', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to delete admin',
    });
  }
});

/**
 * POST /api/admins/:id/approval-bypass
 * Let another user sign in and enroll one Robin Beacon device without approval for an hour.
 */
router.post('/:id/approval-bypass', async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req, 'id'), 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid admin ID' });
      return;
    }
    if (req.session.admin?.id === id) {
      res.status(400).json({ success: false, error: 'Another administrator must allow this for you' });
      return;
    }
    const audit = await transactionAudit(req);
    const until = await grantApprovalBypass(id, (client, allowedUntil) => audit(client, AuditActions.APPROVAL_BYPASS, {
      entityType: 'admin', entityId: String(id), newValues: { until: allowedUntil.toISOString() },
    }));
    if (!until) {
      res.status(404).json({ success: false, error: 'Admin not found' });
      return;
    }
    res.json({ success: true, data: { until } });
  } catch (error) {
    logger.error('Failed to allow sign-in without approval', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Failed to allow sign-in without approval' });
  }
});

export default router;
