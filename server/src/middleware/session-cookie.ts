import type { Request, Response, NextFunction } from 'express';
import { config } from '../config.js';

export const SESSION_COOKIE = 'robin.admin.sid';

/**
 * Up to 1.9.1 the session cookie carried Domain=localhost unless COOKIE_DOMAIN named another. A browser
 * that still holds one sends it ahead of the host-only cookie of a later sign-in, and the session would
 * be looked up by the stale one. Keeps the newest and has the browser drop the old one.
 */
export function dropLegacySessionCookie(req: Request, res: Response, next: NextFunction): void {
  const cookies = req.headers.cookie?.split(';') ?? [];
  const sessions = cookies.filter(cookie => cookie.trim().startsWith(`${SESSION_COOKIE}=`));
  if (sessions.length > 1) {
    const newest = sessions[sessions.length - 1];
    req.headers.cookie = cookies.filter(cookie => cookie === newest || !sessions.includes(cookie)).join(';');
    res.clearCookie(SESSION_COOKIE, {
      domain: 'localhost',
      path: config.cookiePath,
      secure: config.cookieSecure,
      sameSite: 'lax',
    });
  }
  next();
}
