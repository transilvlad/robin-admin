import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../context/ConfirmContext';
import { HostSecurityAddressesPage } from './HostSecurityAddresses';

const { addresses } = vi.hoisted(() => ({ addresses: vi.fn() }));
vi.mock('../api/client', () => ({
  hostSecurityApi: { addresses, saveAddress: vi.fn(), deleteAddress: vi.fn() },
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'admin' } }) }));

describe('Beacon known addresses', () => {
  it('labels device-managed addresses, hides manual actions, and filters on the server', async () => {
    addresses.mockResolvedValue({ data: { items: [
      { id: '1', network: '203.0.113.1/32', label: 'Office', source: 'manual', expiresAt: null },
      { id: '2', network: '203.0.113.2/32', label: 'Robin Beacon: Laptop', source: 'beacon', expiresAt: null },
    ], nextCursor: null } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><ConfirmProvider>
      <HostSecurityAddressesPage />
    </ConfirmProvider></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText('Managed by device')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Office' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Robin Beacon: Laptop' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'beacon' } });
    await waitFor(() => expect(addresses).toHaveBeenCalledWith(undefined, 'beacon'));
  });
});
