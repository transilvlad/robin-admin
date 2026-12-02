import { describe, expect, it } from 'vitest';
import { clientErrorPayload } from './clientErrorPayload';

describe('frontend crash payload', () => {
  it('sanitizes before transport and sends no search, fragment, origin or arbitrary exception fields', () => {
    const error = new TypeError('failed token=private-token user@example.test');
    error.stack = 'TypeError: private repeated\n    at render (https://user:private-pass@example.test/assets/page.js?token=private-query:10:2)';
    Object.assign(error, { body: 'private-body', headers: { cookie: 'private-cookie' } });
    const report = clientErrorPayload(error, '\n    at Page', 'react', '/admin/fleet?token=private-route#private-hash', 'build-123');
    expect(report).toMatchObject({ errorName: 'TypeError', route: '/admin/fleet', buildId: 'build-123', stack: '    at render (/assets/page.js:10:2)' });
    expect(JSON.stringify(report)).not.toContain('private');
    expect(JSON.stringify(report)).not.toContain('user@example.test');
  });

  it('masks escaped quotes and unterminated quoted credentials before transport', () => {
    const error = new Error(String.raw`password="private\" tail" token='private\' suffix' secret="private unfinished`);
    const report = clientErrorPayload(error);
    for (const fragment of ['private', 'tail', 'suffix', 'unfinished']) expect(report.message).not.toContain(fragment);
  });

  it('bounds multibyte messages and frames, masks recovery tokens and avoids serializing rejection objects', () => {
    const error = new Error('€'.repeat(10000));
    error.stack = ('    at Page\n').repeat(1000);
    const report = clientErrorPayload(error, '', 'window', '/admin/reset-password/short-secret', 'bad\nvalue');
    expect(new TextEncoder().encode(report.message).length).toBeLessThanOrEqual(512);
    expect(report.stack.split('\n')).toHaveLength(16);
    expect(report.route).toBe('/admin/reset-password/[redacted]');
    expect(report.buildId).toBe('unknown');
    expect(clientErrorPayload({ secret: 'private' }).message).toBe('Non-Error exception');
    expect(clientErrorPayload(error, '', 'react', '/admin/' + 'a'.repeat(220) + '/' + 's'.repeat(40)).route).toBe('/admin/[id]/[id]');
  });
});
