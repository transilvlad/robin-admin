import express, { type NextFunction, type Request, type Response } from 'express';
import { fleetAgentCredentialMatches } from '../db/queries/fleet-agents.js';

// Callers that have not signed in or shown an API key or a fleet agent's
// credential send small bodies only.
const ANONYMOUS_BODY_LIMIT = '1mb';
const ANONYMOUS_BODY_BYTES = 1024 * 1024;

/**
 * Whether a request with a large body comes from an enrolled fleet agent. Its
 * route checks the credential again; this only decides how large a body is
 * parsed before that, so a body that is small anyway needs no lookup.
 */
async function isLargeAgentRequest(req: Request): Promise<boolean> {
  const length = Number(req.headers['content-length'] ?? Infinity);
  if (length <= ANONYMOUS_BODY_BYTES && !req.headers['content-encoding']) return false;
  const agentId = req.get('x-robin-agent-id')?.trim();
  const token = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1].trim();
  return Boolean(agentId && token) && fleetAgentCredentialMatches(agentId!, token!);
}

const hostSecurityParsers = [ANONYMOUS_BODY_LIMIT, '4mb'].map((limit) => express.json({ limit, inflate: false }));

/** The body of a host security report, up to 4 MB from an enrolled agent. */
export async function hostSecurityBody(req: Request, res: Response, next: NextFunction): Promise<void> {
  const [small, large] = hostSecurityParsers;
  try {
    (await isLargeAgentRequest(req) ? large : small)(req, res, next);
  } catch (error) {
    next(error);
  }
}

/** JSON and form bodies of every route without a parser of its own. */
export function generalRequestBody(limit: string) {
  const parsers = [express.json({ limit }), express.urlencoded({ extended: true, limit })];
  const anonymousParsers = [
    express.json({ limit: ANONYMOUS_BODY_LIMIT }),
    express.urlencoded({ extended: true, limit: ANONYMOUS_BODY_LIMIT }),
  ];
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const path = req.path.toLowerCase();
    if (path === '/api/modules' || path.startsWith('/api/modules/') || path === '/api/logs/ingest' || path === '/api/logs/sentry') {
      next();
      return;
    }
    let known = Boolean(req.session?.admin || req.apiKey);
    if (!known && path.startsWith('/api/fleet/agent/')) {
      try {
        known = await isLargeAgentRequest(req);
      } catch (error) {
        next(error);
        return;
      }
    }
    const [json, form] = known ? parsers : anonymousParsers;
    json(req, res, (error?: unknown) => {
      if (error) next(error);
      else form(req, res, next);
    });
  };
}
