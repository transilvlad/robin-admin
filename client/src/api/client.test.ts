import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, authApi, clientErrorsApi, logsApi, profileApi, queueApi } from './client';

describe('API client response handling', () => {
  afterEach(() => vi.restoreAllMocks());

  it('accepts an empty successful response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    await expect(authApi.me()).resolves.toEqual({});
  });

  it('reports non-JSON error responses without leaking parser errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>bad gateway</html>', {
      status: 502,
      statusText: 'Bad Gateway',
      headers: { 'Content-Type': 'text/html' },
    }));

    await expect(authApi.me()).rejects.toMatchObject({
      message: 'Bad Gateway',
      status: 502,
    } satisfies Partial<ApiError>);
  });

  it('wraps network failures as API errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(authApi.me()).rejects.toMatchObject({
      message: 'Failed to fetch',
      status: 0,
    } satisfies Partial<ApiError>);
  });

  it('uses the normal credentials and CSRF token for a keepalive crash report', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ success: true, data: { csrfToken: 'test-csrf' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await clientErrorsApi.report({ errorName: 'TypeError', message: 'failed', route: '/fleet', buildId: 'build-123', stack: '', componentStack: '', source: 'react' });
    const [url, options] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(String(url)).toMatch(/\/api\/client-errors$/);
    expect(options).toMatchObject({ method: 'POST', credentials: 'include', keepalive: true });
    expect(new Headers(options?.headers).get('X-CSRF-Token')).toBe('test-csrf');
  });

  describe('when another tab replaces the browser session', () => {
    /** A freshly loaded tab, and the session the browser holds. */
    async function freshTab() {
      vi.resetModules();
      const { authApi: auth, profileApi: profile } = await import('./client');
      const session = { account: 1, token: 'first' };
      const sent: Array<string | null> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/auth/me')) return Response.json({ success: true, data: { id: session.account } });
        if (url.endsWith('/auth/csrf')) return Response.json({ success: true, data: { csrfToken: session.token } });
        if (url.endsWith('/auth/login')) {
          Object.assign(session, { account: 2, token: 'signed-in-here' });
          return Response.json({ success: true, data: { id: 2 } });
        }
        sent.push(new Headers(init?.headers).get('X-CSRF-Token'));
        return sent[sent.length - 1] === session.token
          ? Response.json({ success: true, data: {} })
          : Response.json({ success: false, error: 'Invalid CSRF token' }, { status: 403 });
      });
      await auth.me();
      return { auth, session, sent, change: () => profile.changePassword('a', 'b') };
    }
    const refused = { status: 403, message: expect.stringContaining('Another account') };

    it('fetches a new token once for the same account, without a reload', async () => {
      const { session, sent, change } = await freshTab();
      await change();
      session.token = 'second';
      await change();
      await change();
      expect(sent).toEqual(['first', 'first', 'second', 'second']);
    });

    it('refuses every change once another account is signed in', async () => {
      const { auth, session, sent, change } = await freshTab();
      await change();
      Object.assign(session, { account: 2, token: 'theirs' });
      await expect(change()).rejects.toMatchObject(refused);
      await expect(change()).rejects.toMatchObject(refused);
      await expect(change()).rejects.toMatchObject(refused);
      // Asking who is signed in does not make this tab theirs, and it does not sign them out.
      await auth.me();
      await expect(change()).rejects.toMatchObject(refused);
      await expect(auth.logout()).rejects.toMatchObject(refused);
      expect(sent).toEqual(['first', 'first']);
      // Signing in here does.
      await auth.login('b@example.test', 'b');
      await change();
      expect(sent[sent.length - 1]).toBe('signed-in-here');
    });

    it('refuses the first change of a tab too, and changes sent together', async () => {
      const { session, sent, change } = await freshTab();
      Object.assign(session, { account: 2, token: 'theirs' });
      const results = await Promise.allSettled([change(), change()]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
      await expect(change()).rejects.toMatchObject(refused);
      expect(sent).toEqual([]);
    });

    it('sends no change when it cannot tell who is signed in', async () => {
      const { sent, change } = await freshTab();
      const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => (String(input).endsWith('/auth/me')
        ? Response.json({ success: false, error: 'busy' }, { status: 503 }) : answer(input, init)));
      await expect(change()).rejects.toMatchObject({ status: 503 });
      expect(sent).toEqual([]);
    });
  });

  it('gives up when the new token is refused too', async () => {
    const changes: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/me')) return Response.json({ success: true, data: { id: 1 } });
      if (url.endsWith('/auth/csrf')) return Response.json({ success: true, data: { csrfToken: 'refused' } });
      changes.push(url);
      return Response.json({ success: false, error: 'Invalid CSRF token' }, { status: 403 });
    });
    await authApi.me();
    await expect(profileApi.changePassword('a', 'b')).rejects.toMatchObject({ status: 403, message: 'Invalid CSRF token' });
    expect(changes).toHaveLength(2);
  });

  it('sends exact Logs filters without splitting commas', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ success: true, data: { rows: [], limit: 200, truncated: false, query: '*' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));

    await logsApi.search({
      start: 100,
      end: 200,
      serviceIds: ['checkout, europe', 'worker'],
      sourceNames: ['collector, production', 'other'],
    });

    const url = new URL(String(fetchMock.mock.calls[0][0]), 'https://admin.example.test');
    expect(url.searchParams.getAll('serviceIds')).toEqual(['checkout, europe', 'worker']);
    expect(url.searchParams.getAll('sourceNames')).toEqual(['collector, production', 'other']);
  });

  it('waits for a queue change as long as the server gives it, and for a read 30 seconds', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => (String(input).endsWith('/auth/csrf')
        ? Promise.resolve(Response.json({ success: true, data: { csrfToken: 'test-csrf' } }))
        : new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })));
      const read = queueApi.list();
      const readFails = expect(read).rejects.toMatchObject({ message: 'Request timed out or was cancelled' });
      let changeSettled = false;
      const change = queueApi.bulkBounce(['a']);
      change.catch(() => undefined).finally(() => { changeSettled = true; });

      await vi.advanceTimersByTimeAsync(31_000);
      await readFails;
      // The server gives a bounce five minutes.
      await vi.advanceTimersByTimeAsync(4.5 * 60_000);
      expect(changeSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(change).rejects.toMatchObject({ status: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});
