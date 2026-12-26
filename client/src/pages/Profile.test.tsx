import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProfilePage } from './Profile';
import { ApiError } from '../api/client';

const { profileGetMock, profileUpdateMock, profileChangePasswordMock, logoutMock, checkAuthMock, useAuthMock } = vi.hoisted(() => ({
  profileGetMock: vi.fn(),
  profileUpdateMock: vi.fn(),
  profileChangePasswordMock: vi.fn(),
  logoutMock: vi.fn(),
  checkAuthMock: vi.fn(),
  useAuthMock: vi.fn(),
}));

vi.mock('../api/client', () => ({
  profileApi: {
    get: profileGetMock,
    update: profileUpdateMock,
    changePassword: profileChangePasswordMock,
  },
  ApiError: class ApiError extends Error {
    constructor(message: string, public status = 400, public details?: string[]) {
      super(message);
    }
  },
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

vi.mock('../components/beacon/BeaconDevices', () => ({
  BeaconDevices: () => <div>Device list</div>,
}));

vi.mock('../components/beacon/BeaconDownloads', () => ({
  BeaconDownloads: () => <div>Beacon downloads</div>,
}));

vi.mock('../components/beacon/MySshAccess', () => ({
  MySshAccess: () => <div>SSH access</div>,
}));

vi.mock('../components/ui/PageHeader', () => ({
  PageHeader: ({ title, description }: any) => (
    <div>
      <h1>{title}</h1>
      <p>{description}</p>
    </div>
  ),
}));

vi.mock('../constants/appIcons', () => ({
  appIcons: new Proxy({}, { get: () => () => null }),
}));

describe('ProfilePage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    useAuthMock.mockReturnValue({
      user: {
        id: 1,
        name: 'Robin Admin',
        email: 'admin@example.com',
        role: 'admin',
        allowedCidrs: [],
      },
      logout: logoutMock,
      checkAuth: checkAuthMock,
    });
    profileGetMock.mockResolvedValue({
      data: {
        id: 1,
        name: 'Robin Admin',
        email: 'admin@example.com',
        role: 'admin',
        allowedCidrs: ['203.0.113.0/24'],
        createdAt: '2024-01-01T00:00:00.000Z',
        lastLogin: '2024-01-02T00:00:00.000Z',
      },
    });
  });

  it('shows admin CIDR restrictions and policy copy', async () => {
    render(<ProfilePage />);

    expect(screen.getByText('Profile')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('203.0.113.0/24')).toBeInTheDocument();
    });

    expect(screen.getByText(/Administrator CIDR restrictions never replace the global IP allowlist/i)).toBeInTheDocument();
  });

  it('renders editable name and email controls for the current profile', async () => {
    render(<ProfilePage />);

    await screen.findByText('203.0.113.0/24');

    expect(screen.getAllByDisplayValue('Robin Admin').length).toBeGreaterThan(0);
    expect(screen.getAllByDisplayValue('admin@example.com').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /save profile/i }).length).toBeGreaterThan(0);
  });

  it('asks for the password only to change the login email, and sends it', async () => {
    profileUpdateMock.mockResolvedValue({ data: { id: 1, name: 'Robin Admin', email: 'new@example.com', role: 'admin' } });
    render(<ProfilePage />);
    await screen.findByText('203.0.113.0/24');
    expect(screen.queryByLabelText('Your password, to change the email')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByLabelText('Your password, to change the email'), { target: { value: 'typed-password' } });
    fireEvent.click(screen.getByRole('button', { name: /save profile/i }));

    await screen.findByText('Profile updated successfully');
    expect(profileUpdateMock).toHaveBeenCalledWith('Robin Admin', 'new@example.com', 'typed-password');
    expect(screen.queryByLabelText('Your password, to change the email')).not.toBeInTheDocument();
  });

  it('shows every password rule the server reports', async () => {
    const rules = ['Password must contain at least one uppercase letter', 'Password must contain at least one number'];
    profileChangePasswordMock.mockRejectedValue(new ApiError(rules.join('; '), 400, rules));
    const { container } = render(<ProfilePage />);
    await screen.findByText('203.0.113.0/24');

    const [current, next, confirm] = container.querySelectorAll('input[type="password"]');
    fireEvent.change(current!, { target: { value: 'old-password' } });
    fireEvent.change(next!, { target: { value: 'lowercase' } });
    fireEvent.change(confirm!, { target: { value: 'lowercase' } });
    fireEvent.click(screen.getByRole('button', { name: /change password/i }));

    for (const rule of rules) expect(await screen.findByText(rule)).toBeInTheDocument();
  });
});
