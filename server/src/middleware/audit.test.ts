import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { REDACTED, redactAuditValues, transactionAudit } from './audit.js';

describe('audit value redaction', () => {
  it('replaces credential-like string fields at any depth', () => {
    expect(redactAuditValues({
      serviceId: 'rspamd',
      rspamdControllerPassword: 'hunter2',
      nested: { apiKey: 'k', webhookUrl: 'https://hooks.example.test/x', dsn: 'postgres://u:p@h/db' },
      list: [{ token: 't' }],
    })).toEqual({
      serviceId: 'rspamd',
      rspamdControllerPassword: REDACTED,
      nested: { apiKey: REDACTED, webhookUrl: REDACTED, dsn: REDACTED },
      list: [{ token: REDACTED }],
    });
  });

  it('keeps flags, counts and empty values so the entry still says what changed', () => {
    expect(redactAuditValues({ passwordChanged: true, secretCount: 2, password: '', token: null }))
      .toEqual({ passwordChanged: true, secretCount: 2, password: '', token: null });
    // A tokenizer is a setting, not a token.
    expect(redactAuditValues({ rspamdBayesTokenizer: 'osb' })).toEqual({ rspamdBayesTokenizer: 'osb' });
  });

  it('redacts a credential-named object wholesale', () => {
    expect(redactAuditValues({ credentials: { user: 'a', pass: 'b' } })).toEqual({ credentials: REDACTED });
  });
});

describe('audit entry in the transaction of a change', () => {
  it('goes through the given client, redacted, and passes a failure on', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{}] }).mockRejectedValueOnce(new Error('disk full'));
    const audit = await transactionAudit({ headers: {}, socket: { remoteAddress: '203.0.113.5' }, session: { admin: { id: 3 } } } as unknown as Request);
    const write = () => audit({ query } as never, 'api_key.create', { entityType: 'api-key', newValues: { name: 'Key', token: 'secret' } });
    await write();
    expect(query.mock.calls[0][1]).toEqual([
      3, 'api_key.create', 'api-key', null, null, JSON.stringify({ name: 'Key', token: REDACTED }), '203.0.113.5',
    ]);
    await expect(write()).rejects.toThrow('disk full');
  });
});
