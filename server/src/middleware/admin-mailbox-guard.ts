import type { Request, Response } from 'express';
import { listAdminLoginEmails } from '../db/queries/admins.js';
import { listMailRoutes } from '../db/queries/aliases.js';
import { hasApiKeyRole } from './security.js';

// Robin itself follows at most 100 aliases in a row.
const MAX_ROUTE_DEPTH = 100;
const MAX_PROTECTED_ADDRESSES = 1_000;

/** The address, and the one it is delivered to where +tags are ignored. */
function withoutTag(address: string): string[] {
  const at = address.lastIndexOf('@');
  const plus = address.indexOf('+');
  return plus > 0 && plus < at ? [address, address.slice(0, plus) + address.slice(at)] : [address];
}

/**
 * The full addresses a route's destination names for mail to `address`. It may
 * list several, name a local part only, or keep the local part of `address`
 * with `@domain` or `%@domain`.
 */
function destinationAddresses(destination: string, address: string): string[] {
  const at = address.lastIndexOf('@');
  return destination.toLowerCase().split(/[\s,]+/).filter(Boolean).map((target) => {
    const named = target.startsWith('@') ? address.slice(0, at) + target : target.replaceAll('%', address.slice(0, at));
    return named.includes('@') ? named : named + address.slice(at);
  });
}

/**
 * Every address that mail for these login emails passes through or ends at,
 * or null when there are too many to follow.
 */
export async function expandAdminAddresses(adminEmails: string[]): Promise<string[] | null> {
  const reached = new Set(adminEmails.flatMap((email) => withoutTag(email.trim().toLowerCase())));
  let next = [...reached];
  for (let depth = 0; next.length > 0; depth += 1) {
    if (depth >= MAX_ROUTE_DEPTH || reached.size > MAX_PROTECTED_ADDRESSES) return null;
    const routes = await listMailRoutes(next);
    next = [...new Set(routes.flatMap(({ address, destination }) => destinationAddresses(destination, address).flatMap(withoutTag)))]
      .filter((address) => !reached.has(address));
    for (const address of next) reached.add(address);
  }
  return [...reached];
}

/** SQL LIKE without an escape character: % is any text, _ any one character. */
function matchesLike(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let lastPercent = -1;
  let resumeAt = 0;
  while (t < text.length) {
    if (pattern[p] === '%') {
      lastPercent = p;
      p += 1;
      resumeAt = t;
    } else if (p < pattern.length && (pattern[p] === '_' || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (lastPercent >= 0) {
      p = lastPercent + 1;
      resumeAt += 1;
      t = resumeAt;
    } else {
      return false;
    }
  }
  while (pattern[p] === '%') p += 1;
  return p === pattern.length;
}

/**
 * Whether the mailbox or alias source `source` decides where mail for one of
 * `addresses` goes: the address itself, its bare local part, or its domain's
 * catch-all. Only an auto alias's source is a pattern.
 */
export function coversAddress(source: string, addresses: string[], isPattern = false): boolean {
  const wanted = source.trim().toLowerCase();
  return addresses.some((address) => {
    const at = address.lastIndexOf('@');
    return wanted === address || wanted === address.slice(0, at) || wanted === address.slice(at)
      || (isPattern && matchesLike(wanted, address));
  });
}

/**
 * Password recovery mails its link to an administrator's login email, so
 * whoever controls a mailbox or alias that mail reaches can become that
 * administrator. Answers 403 and returns false when the caller is not an
 * administrator and one of `sources` is on the way of such mail.
 */
export async function mayChangeMailboxAddresses(req: Request, res: Response, sources: string[], isPattern = false): Promise<boolean> {
  const isAdmin = req.apiKey ? hasApiKeyRole(req, 'admin') : req.session?.admin?.role === 'admin';
  if (isAdmin || !sources.length) return true;
  const guarded = await expandAdminAddresses(await listAdminLoginEmails());
  if (guarded && !sources.some((source) => coversAddress(source, guarded, isPattern))) return true;
  res.status(403).json({
    success: false,
    error: guarded
      ? 'This address receives mail for an administrator\'s sign-in email. Only an administrator can change it.'
      : 'Mail for an administrator\'s sign-in email passes through too many aliases to check. Only an administrator can change mailboxes and aliases.',
  });
  return false;
}
