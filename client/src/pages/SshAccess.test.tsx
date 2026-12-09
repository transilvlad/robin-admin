import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../context/ConfirmContext';
import { SshAccessPage } from './SshAccess';
import { HostSshAccess } from '../components/fleet/HostSshAccess';
import { MySshAccess } from '../components/beacon/MySshAccess';
import { textToLabels } from '../utils/labels';

const api = vi.hoisted(() => ({
  grants: vi.fn(), createGrant: vi.fn(), deleteGrant: vi.fn(), host: vi.fn(),
  mine: vi.fn(), admitOwnAddress: vi.fn(), removeOwnAddress: vi.fn(),
  admins: vi.fn(), agents: vi.fn(),
}));
vi.mock('../api/client', () => ({
  sshAccessApi: {
    grants: api.grants, createGrant: api.createGrant, deleteGrant: api.deleteGrant, host: api.host,
    mine: api.mine, admitOwnAddress: api.admitOwnAddress, removeOwnAddress: api.removeOwnAddress,
  },
  adminsApi: { list: api.admins },
  agentsApi: { list: api.agents },
}));

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><ConfirmProvider>{children}</ConfirmProvider></MemoryRouter></QueryClientProvider>);
}

const grant = {
  id: '7', adminId: 3, adminName: 'Ana', adminEmail: 'ana@example.test', network: null, ownerAdminId: null, ownerName: null,
  agentId: null, agentName: null, hostLabels: { env: 'staging' }, reason: 'On call', createdBy: 'Operator',
  createdAt: '2026-12-09T10:00:00Z', expiresAt: null,
};

beforeEach(() => {
  Object.values(api).forEach(mock => mock.mockReset());
});
afterEach(cleanup);

describe('textToLabels', () => {
  it('reads key=value pairs by line or comma', () => {
    expect(textToLabels('env=staging, role=mail\n')).toEqual({ labels: { env: 'staging', role: 'mail' }, error: null });
    expect(textToLabels('env').error).toMatch(/key=value/);
  });
});

describe('SshAccessPage', () => {
  it('lists grants and adds a user grant scoped by labels', async () => {
    api.grants.mockResolvedValue({ data: [grant] });
    api.admins.mockResolvedValue({ data: [{ id: 3, name: 'Ana', email: 'ana@example.test', disabled: false }] });
    api.agents.mockResolvedValue({ data: [] });
    api.createGrant.mockResolvedValue({ data: [grant] });
    wrap(<SshAccessPage />);
    expect(await screen.findByText('Ana')).toBeInTheDocument();
    expect(screen.getByText('env=staging')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add grant/ }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: 'Ana (ana@example.test)' });
    fireEvent.change(within(dialog).getByLabelText('User'), { target: { value: '3' } });
    fireEvent.change(within(dialog).getByLabelText('Host labels'), { target: { value: 'env=staging' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add grant' }));
    await waitFor(() => expect(api.createGrant).toHaveBeenCalledWith({
      adminId: 3, hostLabels: { env: 'staging' }, reason: '', expiresAt: null,
    }));
  });

  it('requires an expiry for network grants before calling the server', async () => {
    api.grants.mockResolvedValue({ data: [] });
    api.admins.mockResolvedValue({ data: [] });
    api.agents.mockResolvedValue({ data: [] });
    wrap(<SshAccessPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Add grant/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Networks' }));
    fireEvent.change(within(dialog).getByLabelText('IP addresses or CIDRs'), { target: { value: '203.0.113.7' } });
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Add grant' }).closest('form')!);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Network grants need an expiry');
    expect(api.createGrant).not.toHaveBeenCalled();
  });
});

describe('HostSshAccess', () => {
  it('shows the gate, who it admits and the logins it would refuse, and can open the host', async () => {
    api.host.mockResolvedValue({ data: {
      gate: { enabled: true, mode: 'enforcing', ports: [22], breakGlass: ['192.0.2.0/24'], entries: 1, appliedEtag: null, error: null, reportedAt: '2026-12-09T10:00:00Z' },
      entries: [{ kind: 'beacon', grantId: null, network: '203.0.113.10/32', expiresAt: '2026-12-09T12:00:00Z', adminId: 3, adminName: 'Ana', deviceName: 'Laptop', reason: '' }],
      refusedLogins: [{ sourceIp: '198.51.100.99', logins: 2, lastSeenAt: '2026-12-09T09:00:00Z', users: ['deploy'] }],
    } });
    api.createGrant.mockResolvedValue({ data: [] });
    wrap(<HostSshAccess hostId="host-1" hostName="mail-1" />);
    expect(await screen.findByText('Enforcing')).toBeInTheDocument();
    expect(screen.getByText('192.0.2.0/24')).toBeInTheDocument();
    expect(screen.getByText('203.0.113.10/32')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.99')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open for 30 minutes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.createGrant).toHaveBeenCalledWith(expect.objectContaining({
      networks: ['0.0.0.0/0', '::/0'], agentId: 'host-1',
    })));
  });
});

describe('MySshAccess', () => {
  it('explains when the user has no access', async () => {
    api.mine.mockResolvedValue({ data: { grants: [], ownAddresses: [], currentAddress: '198.51.100.7' } });
    wrap(<MySshAccess />);
    expect(await screen.findByText('You have no SSH access grants.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Admit my current address' })).not.toBeInTheDocument();
  });

  it('admits the current address for the chosen time', async () => {
    api.mine.mockResolvedValue({ data: { grants: [grant], ownAddresses: [], currentAddress: '198.51.100.7' } });
    api.admitOwnAddress.mockResolvedValue({ data: {} });
    wrap(<MySshAccess />);
    expect(await screen.findByText(/Hosts labelled env=staging/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('How long'), { target: { value: '240' } });
    fireEvent.click(screen.getByRole('button', { name: 'Admit my current address' }));
    await waitFor(() => expect(api.admitOwnAddress).toHaveBeenCalledWith(240));
  });
});
