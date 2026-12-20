import express, { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import { requireAuth } from '../middleware/auth.js';
import { logger } from '../logger.js';
import { sanitizeClientError } from '../services/client-errors.js';

export const clientErrorBody = Router().use((req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    return res.status(415).json({ success: false, error: 'Frontend reports require JSON' });
  }
  next();
}, express.json({ limit: '16kb', inflate: false }));

export function createClientErrorsRouter() {
  const router = Router();
  const options = { windowMs: 60_000, standardHeaders: true, legacyHeaders: false };
  router.post('/', requireAuth,
    rateLimit({ ...options, limit: 6, keyGenerator: req => req.session?.admin
      ? `admin:${req.session.admin.id}` : `api-key:${req.apiKey?.id}` }),
    rateLimit({ ...options, limit: 30, keyGenerator: () => 'frontend-errors' }),
    (req, res) => {
      const report = sanitizeClientError(req.body);
      if (!report) return res.status(400).json({ success: false, error: 'A frontend error message is required' });
      const { message, ...details } = report;
      logger.error('Frontend crash', { reportId: randomUUID(), ...details, errorMessage: message });
      res.sendStatus(204);
    });
  return router;
}

export default createClientErrorsRouter();
