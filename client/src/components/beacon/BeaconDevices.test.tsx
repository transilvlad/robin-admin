import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../../context/ConfirmContext';
import { BeaconDevices } from './BeaconDevices';

const { devices, revoke } = vi.hoisted(() => ({ devices: vi.fn(), revoke: vi.fn() }));
vi.mock('../../api/client', () => ({ beaconApi: { devices, revoke } }));

describe('Beacon devices', () => {
  beforeEach(() => {
    devices.mockReset().mockResolvedValue({ data: [{
      id: 'device-1', name: 'Laptop', platform: 'linux', arch: 'amd64', appVersion: '1.0.0',
      adminName: 'Jane', adminEmail: 'jane@example.test', lastSeenAt: null, revokedAt: null,
      addresses: [{ network: '203.0.113.1/32', family: 4, expiresAt: '2030-01-01T00:00:00Z' }],
    }] });
    revoke.mockReset().mockResolvedValue({ data: null });
  });

  it('shows device leases and revokes only after confirmation', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><ConfirmProvider><BeaconDevices /></ConfirmProvider></QueryClientProvider>);
    expect(await screen.findByText('203.0.113.1/32')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Laptop' }));
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('device-1', false));
  });

  it('reports an incomplete device response instead of claiming there are no devices', async () => {
    devices.mockResolvedValue({});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><ConfirmProvider><BeaconDevices /></ConfirmProvider></QueryClientProvider>);
    expect(await screen.findByText(/the server did not return the device list/i)).toBeInTheDocument();
    expect(screen.queryByText('No Robin Beacon devices are registered.')).not.toBeInTheDocument();
  });
});
