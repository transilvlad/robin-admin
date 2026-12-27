/**
 * Authentication routes.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { Router, Request, Response } from 'express';
import { getAdminByEmail, getAdminById, resetAdminPasswordWithRecoveryToken, updateLastLogin } from '../db/queries/admins.js';
import { ApprovalError, consumeApproval } from '../db/queries/approvals.js';
import { MAX_APPROVAL_WAIT_SECONDS, waitForApproval } from '../services/approvals.js';
import { startLoginApproval } from '../services/login-approval.js';
import { updateAdmin } from '../db/queries/admins.js';
import { query } from '../db/connection.js';
import { hashAdminPassword, spendPasswordCheck, validatePasswordStrength, verifyAdminPassword } from '../services/password.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit, transactionAudit, AuditActions } from '../middleware/audit.js';
import { needsSetup } from '../db/schema.js';
import { getConfig } from '../db/queries/config.js';
import {
  countRecentFailedLogins,
  getAccountLoginPressure,
  getActiveLoginLock,
  recordLoginAttempt,
} from '../db/queries/security.js';
import { getClientRateKey, getCsrfToken, getTrustedClientIp } from '../middleware/security.js';
import { SESSION_COOKIE } from '../middleware/session-cookie.js';
import { logger } from '../logger.js';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { createEmailToken, hashEmailToken } from '../db/queries/email.js';
import { enqueuePasswordRecoveryEmail } from '../services/email/messages.js';

const router = Router();

// Rate limit for login attempts
// Each poll waits up to 25 seconds, so a waiting sign-in needs only a few a minute.
const approvalPollLimiter = rateLimit({
  keyGenerator: (req) => getClientRateKey(req),
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests' },
});

const loginLimiter = rateLimit({
  // The same client IP as every other security decision, not Express's req.ip,
  // which trusts one X-Forwarded-For hop even when nothing proxies the request.
  keyGenerator: (req) => getClientRateKey(req),
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.loginMaxRequests,
  message: {
    success: false,
    error: 'Too many login attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const recoveryLimiter = rateLimit({
  keyGenerator: (req) => getClientRateKey(req),
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: {
    success: false,
    error: 'Too many recovery attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * GET /api/setup/status
 * Check if first-time setup is needed.
 */
router.get('/setup/status', async (_req: Request, res: Response) => {
  try {
    const setupRequired = await needsSetup();
    res.json({
      success: true,
      data: { setupRequired },
    });
  } catch (error) {
    logger.error('Failed to check setup status', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Failed to check setup status',
    });
  }
});

/**
 * POST /api/auth/login
 * Authenticate an admin user.
 */
router.post('/login', loginLimiter, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = String(email ?? '').toLowerCase().trim();
    const ipAddress = await getTrustedClientIp(req);
    const userAgent = req.headers['user-agent'];
    const cfg = await getConfig();

    if (!email || !password) {
      res.status(400).json({
        success: false,
        error: 'Email and password are required',
      });
      return;
    }

    if (cfg.loginProtectionEnabled) {
      const activeLock = await getActiveLoginLock(normalizedEmail, ipAddress);
      if (activeLock) {
        await recordLoginAttempt({
          email: normalizedEmail,
          ipAddress,
          userAgent,
          success: false,
          failureReason: 'locked',
          lockedUntil: activeLock.until,
          locksIp: activeLock.locksIp,
        });
        await logAudit(req, AuditActions.ADMIN_LOGIN_LOCKED, {
          entityType: 'admin',
          entityId: normalizedEmail,
          newValues: { ipAddress, lockedUntil: activeLock.until.toISOString() },
        });
        res.status(429).json({
          success: false,
          error: 'Too many login attempts. Please try again later.',
        });
        return;
      }
      await slowDownGuessing(normalizedEmail, ipAddress, cfg);
    }

    const admin = await getAdminByEmail(normalizedEmail);
    if (!admin) {
      await spendPasswordCheck(password);
      await handleFailedLogin(req, normalizedEmail, ipAddress, userAgent, 'invalid_credentials');
      res.status(401).json({
        success: false,
        error: 'Invalid email or password',
      });
      return;
    }

    if (admin.disabled) {
      await spendPasswordCheck(password);
      await handleFailedLogin(req, normalizedEmail, ipAddress, userAgent, 'disabled');
      res.status(401).json({
        success: false,
        error: 'Invalid email or password',
      });
      return;
    }

    const isValid = await verifyAdminPassword(password, admin.passwordHash);
    if (!isValid) {
      await handleFailedLogin(req, normalizedEmail, ipAddress, userAgent, 'invalid_credentials');
      res.status(401).json({
        success: false,
        error: 'Invalid email or password',
      });
      return;
    }

    let approval;
    try {
      approval = await startLoginApproval(admin, ipAddress);
    } catch (error) {
      if (!(error instanceof ApprovalError)) throw error;
      res.status(error.status).json({ success: false, error: error.message });
      return;
    }
    if (approval.kind === 'refused') {
      await handleFailedLogin(req, normalizedEmail, ipAddress, userAgent, 'approval_unavailable');
      res.status(403).json({ success: false, error: approval.message });
      return;
    }
    if (approval.kind === 'pending') {
      // The new session can only wait for the approval; requireAuth refuses it everywhere else.
      await regenerateSession(req);
      req.session.pendingLogin = { adminId: admin.id, email: normalizedEmail, approvalId: approval.id };
      res.status(202).json({ success: true, data: { approval: { number: approval.number, expiresAt: approval.expiresAt } } });
      return;
    }
    await completeLogin(req, res, admin, ipAddress, userAgent);
  } catch (error) {
    logger.error('Login failed', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Login failed',
    });
  }
});

// Guesses spread over many addresses never reach one address's limit. Past this
// many times the account's limit, each try waits. It is never a lock, which
// would keep the owner out, and addresses the account signs in from do not wait.
const ACCOUNT_SLOWDOWN_FACTOR = 5;
const ACCOUNT_SLOWDOWN_MS = 5_000;

async function slowDownGuessing(email: string, ipAddress: string, cfg: Awaited<ReturnType<typeof getConfig>>): Promise<void> {
  const threshold = cfg.loginMaxAttemptsPerEmail * ACCOUNT_SLOWDOWN_FACTOR;
  const { failures, knownAddress } = await getAccountLoginPressure({ email, ipAddress, windowMinutes: cfg.loginLockoutMinutes });
  if (failures < threshold || knownAddress) return;
  if (failures % threshold === 0) {
    logger.warn('Many failed sign-ins for one account from different addresses; slowing further tries', { email, failures });
  }
  await sleep(ACCOUNT_SLOWDOWN_MS);
}

function storedPendingLogin(req: Request, approvalId: string): Promise<boolean> {
  return new Promise(resolve => {
    req.sessionStore.get(req.sessionID, (error, stored) => {
      resolve(!error && (stored as { pendingLogin?: { approvalId?: string } } | null | undefined)?.pendingLogin?.approvalId === approvalId);
    });
  });
}

function regenerateSession(req: Request): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function completeLogin(
  req: Request,
  res: Response,
  admin: { id: number; uid: string; name: string; email: string; role: 'viewer' | 'editor' | 'admin'; allowedCidrs: string[] },
  ipAddress: string,
  userAgent: string | undefined,
  approvalId?: string,
): Promise<void> {
  await updateLastLogin(admin.id);
  await regenerateSession(req);

  const now = Date.now();
  req.session.admin = {
    id: admin.id,
    uid: admin.uid,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    allowedCidrs: admin.allowedCidrs,
  };
  req.session.authenticatedAt = now;
  req.session.lastSeenAt = now;
  getCsrfToken(req);

  await recordLoginAttempt({
    email: admin.email,
    ipAddress,
    userAgent,
    success: true,
  });

  await logAudit(req, AuditActions.ADMIN_LOGIN, {
    entityType: 'admin',
    entityId: admin.id.toString(),
    ...(approvalId && { newValues: { approvalId } }),
  });

  logger.info('Admin login successful', { email: admin.email, ip: ipAddress });

  res.json({
    success: true,
    data: {
      id: admin.id,
      uid: admin.uid,
      name: admin.name,
      email: admin.email,
      role: admin.role,
      allowedCidrs: admin.allowedCidrs,
      csrfToken: req.session.csrfToken,
    },
  });
}

/**
 * GET /api/auth/login/approval?wait=<seconds>
 * Waits for the pending sign-in's approval in Robin Beacon and completes it.
 */
router.get('/login/approval', approvalPollLimiter, async (req: Request, res: Response) => {
  try {
    const pending = req.session?.pendingLogin;
    if (!pending) {
      res.status(401).json({ success: false, error: 'No sign-in is waiting for approval' });
      return;
    }
    const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), MAX_APPROVAL_WAIT_SECONDS);
    const poll = waitForApproval(pending.approvalId, { adminId: pending.adminId, purpose: 'login' }, wait * 1000);
    res.on('close', poll.cancel);
    const result = await poll.result;
    if (res.writableEnded || res.destroyed) return;
    // The stored session, not this request's copy: another request may have
    // finished the sign-in, or a password reset or disable ended it, while we waited.
    if (!await storedPendingLogin(req, pending.approvalId)) {
      res.status(401).json({ success: false, error: 'No sign-in is waiting for approval' });
      return;
    }
    if (result?.status === 'pending') {
      res.status(202).json({ success: true, data: { status: 'pending' } });
      return;
    }
    delete req.session.pendingLogin;
    const ipAddress = await getTrustedClientIp(req);
    const userAgent = req.headers['user-agent'];
    if (result?.status === 'approved') {
      // Only one request can use an approval; a concurrent one has already signed in.
      if (!await consumeApproval(pending.approvalId, pending.adminId, 'login')) {
        res.status(401).json({ success: false, error: 'No sign-in is waiting for approval' });
        return;
      }
      const admin = await getAdminById(pending.adminId);
      if (admin && !admin.disabled) {
        await completeLogin(req, res, admin, ipAddress, userAgent, pending.approvalId);
        return;
      }
    }
    const reason = result?.status === 'expired' ? 'approval_expired'
      : result?.status === 'reported' ? 'approval_reported' : 'approval_denied';
    await handleFailedLogin(req, pending.email, ipAddress, userAgent, reason);
    res.status(401).json({
      success: false,
      error: result?.status === 'expired' ? 'The sign-in approval expired' : 'The sign-in was not approved',
    });
  } catch (error) {
    logger.error('Login approval failed', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Login failed' });
  }
});

router.post('/recovery/request', recoveryLimiter, async (req: Request, res: Response) => {
  const normalizedEmail = String(req.body?.email ?? '').toLowerCase().trim();
  try {
    if (normalizedEmail) {
      const admin = await getAdminByEmail(normalizedEmail);
      if (admin && !admin.disabled) {
        const token = createEmailToken();
        await query(
          `INSERT INTO admin_password_recovery_tokens (admin_id, token_hash, requested_ip, expires_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '30 minutes')`,
          [admin.id, token.hash, await getTrustedClientIp(req)]
        );
        await enqueuePasswordRecoveryEmail({
          email: admin.email,
          token: token.token,
          baseUrl: config.publicBaseUrl,
        });
        await logAudit(req, AuditActions.ADMIN_PASSWORD_RECOVERY_REQUESTED, {
          entityType: 'admin',
          entityId: String(admin.id),
          newValues: { email: admin.email },
        });
      }
    }
    res.status(202).json({ success: true, message: 'If the account exists, recovery instructions will be emailed.' });
  } catch (error) {
    logger.error('Password recovery request failed', { error: (error as Error).message });
    res.status(202).json({ success: true, message: 'If the account exists, recovery instructions will be emailed.' });
  }
});

router.post('/recovery/reset', recoveryLimiter, async (req: Request, res: Response) => {
  try {
    const token = String(req.body?.token ?? '');
    const password = String(req.body?.password ?? '');
    const validation = validatePasswordStrength(password);
    if (!token || !validation.valid) {
      res.status(400).json({ success: false, error: validation.valid ? 'Recovery token is required' : validation.errors.join('; ') });
      return;
    }
    const audit = await transactionAudit(req);
    const admin = await resetAdminPasswordWithRecoveryToken(hashEmailToken(token), await hashAdminPassword(password),
      (client, { id, email }) => audit(client, AuditActions.ADMIN_PASSWORD_RECOVERY_COMPLETED, {
        entityType: 'admin',
        entityId: String(id),
        newValues: { email },
      }));
    if (!admin) {
      res.status(400).json({ success: false, error: 'Recovery token is invalid or expired' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    logger.error('Password recovery reset failed', { error: (error as Error).message });
    res.status(500).json({ success: false, error: 'Password reset failed' });
  }
});

async function handleFailedLogin(
  req: Request,
  email: string,
  ipAddress: string,
  userAgent: string | undefined,
  reason: string
): Promise<void> {
  const cfg = await getConfig();
  let lockedUntil: Date | null = null;
  let locksIp = false;

  if (cfg.loginProtectionEnabled) {
    const counts = await countRecentFailedLogins({
      email,
      ipAddress,
      windowMinutes: cfg.loginLockoutMinutes,
    });
    const nextEmailFailures = counts.byEmail + 1;
    const nextIpFailures = counts.byIp + 1;
    locksIp = nextIpFailures >= cfg.loginMaxAttemptsPerIp;
    if (
      nextEmailFailures >= cfg.loginMaxAttemptsPerEmail ||
      locksIp ||
      nextEmailFailures >= cfg.maxLoginAttempts
    ) {
      lockedUntil = new Date(Date.now() + cfg.loginLockoutMinutes * 60 * 1000);
    }
  }

  await recordLoginAttempt({
    email,
    ipAddress,
    userAgent,
    success: false,
    failureReason: reason,
    lockedUntil,
    locksIp,
  });

  await logAudit(req, lockedUntil ? AuditActions.ADMIN_LOGIN_LOCKED : AuditActions.ADMIN_LOGIN_FAILED, {
    entityType: 'admin',
    entityId: email,
    newValues: {
      reason,
      ipAddress,
      lockedUntil: lockedUntil?.toISOString(),
    },
  });
}

/**
 * POST /api/auth/logout
 * End the current session.
 */
router.post('/logout', requireAuth, async (req: Request, res: Response) => {
  try {
    const adminId = req.session.admin?.id;

    // Audit log
    await logAudit(req, AuditActions.ADMIN_LOGOUT, {
      entityType: 'admin',
      entityId: adminId?.toString(),
    });

    req.session.destroy((err) => {
      if (err) {
        logger.error('Session destruction failed', { error: err.message });
        res.status(500).json({
          success: false,
          error: 'Logout failed',
        });
        return;
      }

      res.clearCookie(SESSION_COOKIE, {
        domain: config.nodeEnv === 'production' ? config.cookieDomain : undefined,
        path: config.cookiePath,
        secure: config.cookieSecure,
        sameSite: 'lax',
      });
      res.json({
        success: true,
        message: 'Logged out successfully',
      });
    });
  } catch (error) {
    logger.error('Logout failed', { error: (error as Error).message });
    res.status(500).json({
      success: false,
      error: 'Logout failed',
    });
  }
});

/**
 * GET /api/auth/csrf
 * Return the current session CSRF token.
 */
router.get('/csrf', requireAuth, (req: Request, res: Response) => {
  res.json({
    success: true,
    data: { csrfToken: getCsrfToken(req) },
  });
});

/**
 * GET /api/auth/me
 * Get current authenticated admin info.
 */
router.get('/me', requireAuth, (req: Request, res: Response) => {
  res.json({
    success: true,
    data: req.session.admin,
  });
});

export default router;
