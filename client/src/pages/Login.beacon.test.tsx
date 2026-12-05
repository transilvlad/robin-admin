import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { LoginPage } from './Login';

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, isLoading: false, login: vi.fn() }),
}));
vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  authApi: { getSetupStatus: vi.fn().mockResolvedValue({ data: { setupRequired: false } }) },
}));

function Location() {
  const location = useLocation();
  return <div>{location.pathname + location.search}</div>;
}

function renderLogin(returnTo: string) {
  render(
    <MemoryRouter basename="/admin" initialEntries={[{ pathname: '/admin/login', state: { returnTo } }]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Location />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Beacon login return', () => {
  it('preserves the approval query under a configured base path', async () => {
    renderLogin('/beacon/authorize?state=example');
    expect(await screen.findByText('/beacon/authorize?state=example')).toBeInTheDocument();
  });

  it('does not redirect to an arbitrary destination', async () => {
    renderLogin('//evil.example');
    expect(await screen.findByText('/')).toBeInTheDocument();
  });
});
