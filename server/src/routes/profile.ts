/**
 * Profile management routes.
 */

import { Router, Request, Response } from 'express';
import { getAdminById, getAdminByIdWithPassword, invalidateAdminSessions, updateAdmin } from '../db/queries/admins.js';
import { hashAdminPassword, validatePasswordStrength, verifyAdminPassword } from '../services/password.js';
import { requireAuth } from '../middleware/auth.js';
import { transactionAudit, AuditActions } from '../middleware/audit.js';
import { getTrustedClientIp } from '../middleware/security.js';
import { enqueueLoginEmailChangedNotice } from '../services/email/messages.js';
import { logger } from '../logger.js';
import type { Admin } from '../types/index.js';

const router = Router();

// All routes require authentication
router.use(requireAuth);

function toProfilePayload(admin: Admin) {
  return {
    id: admin.id,
    uid: admin.uid,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    allowedCidrs: admin.allowedCidrs,
    createdAt: admin.createdAt,
    lastLogin: admin.lastLogin,
  };
}

/**
 * GET /api/profile
 * Get current user's profile.
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const adminId = req.session.admin?.id;
    if (!adminId) {
      res.status(401).json({
        success: false,
        error: 'Not authenticated',
      });
      return;
    }
    
    const admin = await getAdminById(adminId);
    if (!admin) {
      res.status(404).json({
        success: false,
        error: 'Profile not found',
      });
      return;
    }
    
    res.json({
      success: true,
      data: toProfilePayload(admin),
    });
  } catch (error) {
    logger.error('Failed to get profile', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to get profile',
    });
  }
});

/**
 * PUT /api/profile
 * Update current user's display name and email.
 */
router.put('/', async (req: Request, res: Response) => {
  try {
    const adminId = req.session.admin?.id;
    if (!adminId) {
      res.status(401).json({
        success: false,
        error: 'Not authenticated',
      });
      return;
    }

    const name = String(req.body?.name ?? '').trim();
    const email = String(req.body?.email ?? '').trim().toLowerCase();

    if (!name) {
      res.status(400).json({
        success: false,
        error: 'Name is required',
      });
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      res.status(400).json({
        success: false,
        error: 'Invalid email format',
      });
      return;
    }

    const oldAdmin = await getAdminByIdWithPassword(adminId);
    if (!oldAdmin) {
      res.status(404).json({
        success: false,
        error: 'Profile not found',
      });
      return;
    }

    // The email is where recovery links go: whoever changes it owns the account.
    const emailChanged = email !== oldAdmin.email;
    if (emailChanged) {
      const currentPassword = req.body?.currentPassword;
      if (typeof currentPassword !== 'string' || !currentPassword) {
        res.status(400).json({
          success: false,
          error: 'Current password is required to change the email',
        });
        return;
      }
      if (!await verifyAdminPassword(currentPassword, oldAdmin.passwordHash)) {
        res.status(400).json({
          success: false,
          error: 'Current password is incorrect',
        });
        return;
      }
    }

    const audit = await transactionAudit(req);
    const admin = await updateAdmin(adminId, { name, email }, (client, updated) => audit(client, AuditActions.ADMIN_UPDATE, {
      entityType: 'admin',
      entityId: String(adminId),
      oldValues: { name: oldAdmin.name, email: oldAdmin.email },
      newValues: { name: updated.name, email: updated.email },
    }));
    if (!admin) {
      res.status(404).json({
        success: false,
        error: 'Profile not found',
      });
      return;
    }

    req.session.admin = {
      id: admin.id,
      uid: admin.uid,
      name: admin.name,
      email: admin.email,
      role: admin.role,
      allowedCidrs: admin.allowedCidrs,
    };

    if (emailChanged) {
      try {
        await enqueueLoginEmailChangedNotice({
          oldEmail: oldAdmin.email, newEmail: admin.email, ipAddress: await getTrustedClientIp(req),
        });
      } catch (error) {
        logger.error('Failed to notify the previous login email', { adminId, error: (error as Error).message });
      }
    }

    res.json({
      success: true,
      data: toProfilePayload(admin),
      message: 'Profile updated successfully',
    });
  } catch (error) {
    logger.error('Failed to update profile', { error: (error as Error).message });

    if ((error as Error).message.includes('duplicate key')) {
      res.status(400).json({
        success: false,
        error: 'An admin with this email already exists',
      });
      return;
    }

    res.status(500).json({
      success: false,
      error: 'Failed to update profile',
    });
  }
});

/**
 * PUT /api/profile/password
 * Change current user's password.
 */
router.put('/password', async (req: Request, res: Response) => {
  try {
    const adminId = req.session.admin?.id;
    if (!adminId) {
      res.status(401).json({
        success: false,
        error: 'Not authenticated',
      });
      return;
    }
    
    const { currentPassword, newPassword } = req.body;
    
    if (!currentPassword || !newPassword) {
      res.status(400).json({
        success: false,
        error: 'Current password and new password are required',
      });
      return;
    }
    
    const passwordValidation = validatePasswordStrength(String(newPassword));
    if (!passwordValidation.valid) {
      res.status(400).json({
        success: false,
        error: passwordValidation.errors.join('; '),
        details: passwordValidation.errors,
      });
      return;
    }
    
    const admin = await getAdminByIdWithPassword(adminId);
    if (!admin) {
      res.status(404).json({
        success: false,
        error: 'Profile not found',
      });
      return;
    }
    
    // Verify current password
    const isValid = await verifyAdminPassword(currentPassword, admin.passwordHash);
    if (!isValid) {
      res.status(400).json({
        success: false,
        error: 'Current password is incorrect',
      });
      return;
    }
    
    // Hash new password and update
    const newPasswordHash = await hashAdminPassword(String(newPassword));
    const audit = await transactionAudit(req);
    await updateAdmin(adminId, { passwordHash: newPasswordHash }, async (client) => {
      // A stolen session shouldn't survive its victim changing their password.
      // Keep the current session alive so this request's own login isn't cut off.
      await invalidateAdminSessions(adminId, req.sessionID, client);
      await audit(client, AuditActions.ADMIN_UPDATE, {
        entityType: 'admin',
        entityId: String(adminId),
        newValues: { passwordChanged: true },
      });
    });
    
    logger.info('Password changed', { adminId });
    
    res.json({
      success: true,
      message: 'Password changed successfully',
    });
  } catch (error) {
    logger.error('Failed to change password', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to change password',
    });
  }
});

export default router;
