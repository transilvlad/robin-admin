import { describe, expect, it } from 'vitest';
import { sanitizeClientError } from './client-errors.js';

describe('frontend error sanitization', () => {
  it('keeps actionable frames and strips private fields, credentials and URL parameters', () => {
    const report = sanitizeClientError({ errorName: 'TypeError', message: 'failed token=private-token user@example.test',
      route: '/admin/fleet?token=private-query#private-fragment', buildId: 'build-123',
      stack: 'TypeError: private repeated message\n    at render (https://user:private-pass@example.test/assets/page.js?token=private-stack:10:2)',
      componentStack: '\n    at Page\nprivate dump', body: 'private-body', headers: { cookie: 'private-cookie' } });
    expect(report).toMatchObject({ event: 'frontend_crash', errorName: 'TypeError', route: '/admin/fleet', buildId: 'build-123',
      stack: '    at render (/assets/page.js:10:2)', componentStack: '    at Page' });
    expect(JSON.stringify(report)).not.toContain('private');
    expect(JSON.stringify(report)).not.toContain('user@example.test');
  });

  it('masks escaped quotes and unterminated quoted credentials', () => {
    const message = String.raw`password="private\" tail" token='private\' suffix' secret="private unfinished`;
    expect(sanitizeClientError({ message })?.message).not.toContain('private');
    expect(sanitizeClientError({ message })?.message).not.toContain('tail');
    expect(sanitizeClientError({ message })?.message).not.toContain('suffix');
    expect(sanitizeClientError({ message })?.message).not.toContain('unfinished');
  });

  it('rejects invalid reports and bounds text, frames, route and build identifiers', () => {
    for (const value of [null, [], 'oops', {}, { message: 7 }, { message: ' ' }]) expect(sanitizeClientError(value)).toBeNull();
    const report = sanitizeClientError({ message: '€'.repeat(10000), route: '/admin/reset-password/short-secret',
      buildId: 'bad\nvalue', errorName: 'bad\nvalue', stack: ('    at Frame\n').repeat(1000) });
    expect(report?.route).toBe('/admin/reset-password/[redacted]');
    expect(report?.buildId).toBe('unknown');
    expect(report?.errorName).toBe('Error');
    expect(Buffer.byteLength(report!.message)).toBeLessThanOrEqual(512);
    expect(report?.stack.split('\n')).toHaveLength(16);
    expect(sanitizeClientError({ message: 'failure', route: '//external.test/secret' })?.route).toBe('/');
    expect(sanitizeClientError({ message: 'failure', route: '/admin/' + 'a'.repeat(220) + '/' + 's'.repeat(40) })?.route).toBe('/admin/[id]/[id]');
  });
});
