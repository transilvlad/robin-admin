import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** A freshly loaded tab signed in as account 1, and the session the browser holds. */
async function freshTab() {
  vi.resetModules();
  const { AuthProvider, useAuth } = await import('./AuthContext');
  const session: { account: number | null; token: string; logout: number } = { account: 1, token: 'first', logout: 200 };
  const signOuts: Array<string | null> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/auth/me')) {
      return session.account === null
        ? Response.json({ success: false, error: 'Not signed in' }, { status: 401 })
        : Response.json({ success: true, data: { id: session.account, email: `user${session.account}@example.test` } });
    }
    if (url.endsWith('/auth/csrf')) return Response.json({ success: true, data: { csrfToken: session.token } });
    if (url.endsWith('/auth/logout')) {
      signOuts.push(new Headers(init?.headers).get('X-CSRF-Token'));
      if (session.logout !== 200) return Response.json({ success: false, error: 'refused' }, { status: session.logout });
      session.account = null;
      return Response.json({ success: true });
    }
    return Response.json({ success: false, error: 'not found' }, { status: 404 });
  });

  function Probe() {
    const { user, isLoading, logout } = useAuth();
    return (
      <div>
        <span>{isLoading ? 'loading' : user ? `signed in as ${user.email}` : 'signed out'}</span>
        <button onClick={() => { logout().catch((error: Error) => { document.title = error.message; }); }}>Sign out</button>
      </div>
    );
  }
  render(<AuthProvider><Probe /></AuthProvider>);
  expect(await screen.findByText('signed in as user1@example.test')).toBeInTheDocument();
  return { session, signOuts };
}

describe('AuthProvider', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.title = '';
  });

  it('signs out of the session with its token', async () => {
    const { session, signOuts } = await freshTab();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('signed out')).toBeInTheDocument();
    expect(signOuts).toEqual(['first']);
    expect(session.account).toBeNull();
  });

  it('signs the tab out when another account took the browser session, and leaves that one signed in', async () => {
    const { session, signOuts } = await freshTab();
    Object.assign(session, { account: 2, token: 'theirs' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('signed out')).toBeInTheDocument();
    expect(signOuts).toEqual([]);
    expect(session.account).toBe(2);
    expect(document.title).toBe('');
  });

  it('shows the tab as signed out when its session had ended already', async () => {
    const { session, signOuts } = await freshTab();
    session.logout = 401;
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('signed out')).toBeInTheDocument();
    expect(signOuts).toEqual(['first']);
  });

  it('stays signed in and reports it when signing out fails', async () => {
    const { session, signOuts } = await freshTab();
    session.logout = 503;
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => expect(document.title).toBe('refused'));
    expect(screen.getByText('signed in as user1@example.test')).toBeInTheDocument();
    expect(signOuts).toEqual(['first']);
  });

  it('shows no account when the browser is not signed in', async () => {
    vi.resetModules();
    const { AuthProvider, useAuth } = await import('./AuthContext');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: false, error: 'Not signed in' }, { status: 401 }));
    function Probe() {
      const { isLoading, isAuthenticated } = useAuth();
      return <span>{isLoading ? 'loading' : isAuthenticated ? 'signed in' : 'signed out'}</span>;
    }
    render(<AuthProvider><Probe /></AuthProvider>);

    expect(await screen.findByText('signed out')).toBeInTheDocument();
  });
});
