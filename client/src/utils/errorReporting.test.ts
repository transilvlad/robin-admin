import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { report } = vi.hoisted(() => ({ report: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../api/client', () => ({ clientErrorsApi: { report } }));

describe('local frontend error reporting', () => {
  beforeEach(() => {
    vi.resetModules();
    report.mockReset().mockResolvedValue(undefined);
    vi.spyOn(Date, 'now').mockReturnValue(100000);
  });
  afterEach(() => vi.restoreAllMocks());

  it('reports without Sentry, deduplicates repeats, and caps each minute', async () => {
    const { reportClientError } = await import('./errorReporting');
    const error = new Error('render failed');
    reportClientError(error);
    reportClientError(error);
    expect(report).toHaveBeenCalledOnce();
    for (let i = 0; i < 10; i++) reportClientError(new Error(`failure ${i}`));
    expect(report).toHaveBeenCalledTimes(6);
    vi.mocked(Date.now).mockReturnValue(160000);
    reportClientError(error);
    expect(report).toHaveBeenCalledTimes(7);
  });

  it('does not throw or retry when reporting or serialization fails', async () => {
    const { reportClientError } = await import('./errorReporting');
    report.mockRejectedValue(new Error('offline'));
    expect(() => reportClientError(new Error('failed'))).not.toThrow();
    const broken = new Error('failed');
    Object.defineProperty(broken, 'message', { get() { throw new Error('bad getter'); } });
    expect(() => reportClientError(broken)).not.toThrow();
    await Promise.resolve();
    expect(report).toHaveBeenCalledOnce();
  });

  it('captures runtime errors and rejections, ignores extension noise, and disposes listeners', async () => {
    const { installClientErrorHandlers } = await import('./errorReporting');
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const dispose = installClientErrorHandlers();
    try {
      window.dispatchEvent(new ErrorEvent('error', { error: new Error('runtime failed'), filename: '/assets/page.js' }));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'window', message: 'runtime failed' }));
      window.dispatchEvent(new ErrorEvent('error', { error: new Error('extension failed'), filename: 'chrome-extension://extension/content.js' }));
      expect(report).toHaveBeenCalledOnce();
      const event = new Event('unhandledrejection');
      Object.assign(event, { reason: new Error('async failed') });
      window.dispatchEvent(event);
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'unhandledrejection', message: 'async failed' }));
    } finally { dispose(); }
    for (const name of ['error', 'unhandledrejection']) {
      expect(removed).toHaveBeenCalledWith(name, added.mock.calls.find(call => call[0] === name)![1]);
    }
    expect(report).toHaveBeenCalledTimes(2);
  });
});
