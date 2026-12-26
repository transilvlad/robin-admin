/**
 * The DKIM signing-key API against a REAL Postgres, through the real API-key
 * middleware, with the reader key provisioned the way the suite does it: from
 * the file ROBIN_DKIM_API_KEY_FILE names. Skipped by default; run like the
 * other *.integration.test.ts files, one at a time.
 */
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import session from 'express-session';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, query } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { createApiKey } from '../db/queries/security.js';
import { createDkimDomain, listDkimSelectors, promoteStagedSelector } from '../db/queries/rspamd.js';
import { attachApiKey, csrfProtection, hasApiKeyScope, requiredScopeForRequest } from '../middleware/security.js';
import { createOrRotateDkimKey } from '../services/rspamd.js';
import { bootstrapDkimKeyReaderFromFile, DKIM_KEY_READER_NAME } from '../services/dkim-key-reader-bootstrap.js';
import dkimRoutes, { resetDkimKeyReadAudit } from './dkim.js';

const RUN = process.env.ROLLUP_IT_DB === '1';
const DOMAIN = 'key-api.staging.test';

describe.skipIf(!RUN)('DKIM signing-key API (integration)', () => {
  let base: string;
  let listener: Server;
  let dir: string;
  const readerToken = `robin-dkim-${'a'.repeat(40)}`;

  async function provisionFrom(content: string | null) {
    const file = path.join(dir, 'robin_admin_dkim_api_key');
    if (content === null) {
      await rm(file, { force: true });
    } else {
      await writeFile(file, content);
    }
    process.env.ROBIN_DKIM_API_KEY_FILE = file;
    await bootstrapDkimKeyReaderFromFile();
  }

  async function bootstrapKeys() {
    const result = await query<{ key_prefix: string; scopes: string[]; role: string; revoked: boolean; created_by: number | null }>(
      `SELECT key_prefix, scopes, role, revoked_at IS NOT NULL AS revoked, created_by FROM admin_api_keys WHERE name = $1 ORDER BY id`,
      [DKIM_KEY_READER_NAME]
    );
    return result.rows;
  }

  async function get(domain: string | null, headers: Record<string, string> = {}) {
    const url = domain === null ? `${base}/api/dkim/signing-key` : `${base}/api/dkim/signing-key?domain=${encodeURIComponent(domain)}`;
    const response = await fetch(url, { headers });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() as Record<string, unknown> };
  }

  const reader = () => ({ Authorization: `Bearer ${readerToken}` });

  beforeAll(async () => {
    await initializeSchema();
    await query(`DELETE FROM admin_api_keys WHERE name = $1 OR name LIKE 'dkim-it-%'`, [DKIM_KEY_READER_NAME]);
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain = $1`, [DOMAIN]);
    dir = await mkdtemp(path.join(tmpdir(), 'dkim-key-api-'));

    const app = express();
    app.use(express.json(), session({ secret: 'dkim-key-api-integration-only-secret', resave: false, saveUninitialized: false }));
    app.get('/test/session', (req, res) => {
      req.session.admin = { id: 1, uid: '00000000-0000-0000-0000-000000000001', name: 'Admin', email: 'admin@example.test', role: 'admin' };
      res.json({ ok: true });
    });
    app.use('/api', attachApiKey, csrfProtection);
    app.use('/api/dkim', dkimRoutes);
    listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  }, 120_000);

  beforeEach(() => resetDkimKeyReadAudit());

  afterAll(async () => {
    delete process.env.ROBIN_DKIM_API_KEY_FILE;
    if (listener) await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    await query(`DELETE FROM admin_api_keys WHERE name = $1 OR name LIKE 'dkim-it-%'`, [DKIM_KEY_READER_NAME]);
    await query(`DELETE FROM rspamd_dkim_domains WHERE domain = $1`, [DOMAIN]);
    await rm(dir, { recursive: true, force: true });
    await closePool();
  });

  it('provisions the reader key from the file once, scoped to reading keys only, and replaces it when the file changes', async () => {
    await provisionFrom(null);
    expect(await bootstrapKeys()).toEqual([]);
    await provisionFrom('\n');
    expect(await bootstrapKeys()).toEqual([]);
    await provisionFrom('too-short');
    expect(await bootstrapKeys()).toEqual([]);

    await provisionFrom(`${readerToken}\n`);
    await provisionFrom(readerToken);
    const keys = await bootstrapKeys();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ scopes: ['dkim:read-key'], role: 'viewer', revoked: false, created_by: null });
    // No part of the token is stored in the clear.
    expect(readerToken.startsWith(keys[0].key_prefix)).toBe(false);

    const replacement = `robin-dkim-${'b'.repeat(40)}`;
    await provisionFrom(replacement);
    expect((await bootstrapKeys()).map((key) => key.revoked)).toEqual([true, false]);
    expect((await get(DOMAIN, reader())).status).toBe(401);

    // Back to the first token: its key works again, the other is revoked.
    await provisionFrom(readerToken);
    expect((await bootstrapKeys()).map((key) => key.revoked)).toEqual([false, true]);
    // A file that goes missing leaves the key Robin signs with alone.
    await provisionFrom(null);
    expect((await bootstrapKeys()).map((key) => key.revoked)).toEqual([false, true]);
  });

  it('serves the active key only, for a domain matched without regard to case', async () => {
    await provisionFrom(readerToken);
    expect((await get(DOMAIN, reader())).status).toBe(404);

    const domain = await createDkimDomain({ domain: DOMAIN, signDomain: 'signer.staging.test' });
    const first = await createOrRotateDkimKey(domain.id, 'initial', { checkSoon: false });
    // Staged: not served until it is promoted.
    const staged = await get(DOMAIN, reader());
    expect(staged).toMatchObject({ status: 404, cache: 'no-store', body: { success: false } });

    await promoteStagedSelector(first.id);
    const served = await get('Key-API.Staging.TEST', reader());
    expect(served.status).toBe(200);
    expect(served.cache).toBe('no-store');
    expect(Object.keys(served.body).sort()).toEqual(['domain', 'pem', 'selector']);
    expect(served.body).toMatchObject({ domain: 'signer.staging.test', selector: first.selector });
    expect(String(served.body.pem)).toMatch(/^-----BEGIN PRIVATE KEY-----/);

    // A rotation stages the next key; the current one is still served.
    const next = await createOrRotateDkimKey(domain.id, 'rotate', { checkSoon: false });
    expect((await get(DOMAIN, reader())).body.selector).toBe(first.selector);
    await promoteStagedSelector(next.id);
    expect((await get(DOMAIN, reader())).body.selector).toBe(next.selector);

    // A disabled domain has no key to serve.
    await query('UPDATE rspamd_dkim_domains SET enabled = FALSE WHERE id = $1', [domain.id]);
    expect((await get(DOMAIN, reader())).status).toBe(404);
    await query('UPDATE rspamd_dkim_domains SET enabled = TRUE WHERE id = $1', [domain.id]);
    expect((await listDkimSelectors(domain.id)).map((selector) => selector.state).sort()).toEqual(['active', 'retired']);
  });

  it('answers 400 for a missing or malformed domain', async () => {
    await provisionFrom(readerToken);
    expect((await get(null, reader())).status).toBe(400);
    expect((await get('../etc/passwd', reader())).status).toBe(400);
    expect((await get('a'.repeat(254), reader())).status).toBe(400);
  });

  it('refuses a missing or bad key, a key without the scope, and a browser session', async () => {
    await provisionFrom(readerToken);
    expect(await get(DOMAIN)).toMatchObject({ status: 401, cache: 'no-store' });
    expect((await get(DOMAIN, { Authorization: 'Bearer not-a-key' })).status).toBe(401);

    const other = await createApiKey({
      name: 'dkim-it-metrics', role: 'admin', scopes: ['metrics:read', 'rspamd:read'], allowedCidrs: [], createdBy: null, expiresAt: null,
    });
    const forbidden = await get(DOMAIN, { Authorization: `Bearer ${other.plainText}` });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('API key scope required: dkim:read-key');

    const everything = await createApiKey({
      name: 'dkim-it-all', role: 'admin', scopes: ['*'], allowedCidrs: [], createdBy: null, expiresAt: null,
    });
    expect((await get(DOMAIN, { Authorization: `Bearer ${everything.plainText}` })).status).toBe(200);

    const login = await fetch(`${base}/test/session`);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect((await get(DOMAIN, { Cookie: cookie })).status).toBe(401);
  });

  it('grants the reader key nothing but this endpoint', () => {
    const scopeFor = (baseUrl: string, routePath: string, method = 'GET') =>
      requiredScopeForRequest({ method, baseUrl, path: routePath, originalUrl: baseUrl + routePath } as never);
    const readerRequest = { apiKey: { scopes: ['dkim:read-key'], revokedAt: null, expiresAt: null } } as never;
    expect(scopeFor('/api/dkim', '/signing-key')).toBe('dkim:read-key');
    for (const [baseUrl, routePath, method] of [
      ['/api/rspamd', '/dkim/domains', 'GET'], ['/api/rspamd', '/dkim/selectors/1/promote', 'POST'], ['/api/users', '/', 'GET'],
      ['/api/metrics', '/', 'GET'], ['/api/fleet/services', '/', 'GET'], ['/api', '/anything', 'GET'], ['/api', '/anything', 'POST'],
    ]) {
      // A path without a scope is refused to every API key.
      const scope = scopeFor(baseUrl, routePath, method);
      expect(scope !== null && hasApiKeyScope(readerRequest, scope), baseUrl + routePath).toBe(false);
    }
  });

  it('audits a reader\'s reads of a key once an hour, without the key', async () => {
    await provisionFrom(readerToken);
    await query(`DELETE FROM admin_audit_log WHERE action = 'dkim.signing_key_read'`);
    await get(DOMAIN, reader());
    await get(DOMAIN, reader());
    const entries = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM admin_audit_log WHERE action = 'dkim.signing_key_read'`
    );
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0].new_values).toMatchObject({ domain: DOMAIN, signDomain: 'signer.staging.test' });
    expect(JSON.stringify(entries.rows[0].new_values)).not.toContain('PRIVATE KEY');
  });
});
