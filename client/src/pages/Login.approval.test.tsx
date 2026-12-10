import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './Login';

const { login } = vi.hoisted(() => ({ login: vi.fn() }));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: false, isLoading: false, login }),
}));
vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  authApi: { getSetupStatus: vi.fn().mockResolvedValue({ data: { setupRequired: false } }) },
}));

async function submit() {
  render(<MemoryRouter><LoginPage /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Email'), { target: { value: 'jane@example.test' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('Sign-in approval', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('shows the number to choose in Robin Beacon until the sign-in is decided', async () => {
    let finish: (error?: Error) => void = () => undefined;
    login.mockImplementation((_email, _password, onApproval: (approval: unknown) => void) => {
      onApproval({ number: 370142, expiresAt: new Date().toISOString() });
      return new Promise<void>((resolve, reject) => { finish = error => error ? reject(error) : resolve(); });
    });
    await submit();
    expect(await screen.findByLabelText('Approval number')).toHaveTextContent('370 142');
    finish(new Error('The sign-in was not approved'));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Approval number')).not.toBeInTheDocument();
  });

  it('cancels a pending approval', async () => {
    let signal: AbortSignal | undefined;
    login.mockImplementation((_email, _password, onApproval: (approval: unknown) => void, abort: AbortSignal) => {
      signal = abort;
      onApproval({ number: 120034, expiresAt: new Date().toISOString() });
      return new Promise<void>(() => undefined);
    });
    await submit();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(signal?.aborted).toBe(true);
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});
