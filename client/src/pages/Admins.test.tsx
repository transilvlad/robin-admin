import { beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdminsPage } from './Admins';
const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), revoke: vi.fn(), admins: vi.fn(), allow: vi.fn() }));
vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {}, apiKeysApi: api, adminsApi: { list: api.admins, allowWithoutApproval: api.allow },
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'admin' } }) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirm: () => vi.fn().mockResolvedValue(true) }));
vi.mock('./AdminNotifications', () => ({ AdminNotificationsPage: () => null }));
vi.mock('./AuditLog', () => ({ AuditLogPage: () => null }));
beforeEach(() => {
  cleanup(); vi.clearAllMocks(); localStorage.clear();
  api.list.mockResolvedValue({ success: true, data: [] });
  api.admins.mockResolvedValue({ success: true, data: [] });
  api.create.mockResolvedValue({ success: true, data: { plainText: 'synthetic-test-key' } });
});
it('opens the existing key manager with a write-only telemetry preset', async () => {
  localStorage.setItem('robin-admin.access.tab', 'admins');
  render(<MemoryRouter initialEntries={['/administration/access?tab=apiKeys&preset=telemetry']}><AdminsPage /></MemoryRouter>);
  const name = await screen.findByLabelText('Key name');
  await waitFor(() => expect(screen.getByLabelText('telemetry:write')).toBeChecked());
  expect(screen.getByLabelText('reports:read')).not.toBeChecked();
  expect(screen.getByLabelText('logs:read')).toBeInTheDocument();
  expect(screen.getByLabelText('logs:manage')).toBeInTheDocument();
  fireEvent.change(name, { target: { value: 'Telemetry sender' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
  await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Telemetry sender', role: 'viewer', scopes: ['telemetry:write'] })));
  expect(await screen.findByText('synthetic-test-key')).toBeInTheDocument();
  expect(screen.getByLabelText('telemetry:write')).toBeChecked();
});
it('sends approval options only with the approvals scope', async () => {
  render(<MemoryRouter initialEntries={['/administration/access?tab=apiKeys']}><AdminsPage /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Example app' } });
  expect(screen.queryByPlaceholderText('Leave empty to allow every user')).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('reports:read'));
  fireEvent.click(screen.getByLabelText('approvals:request'));
  fireEvent.click(screen.getByLabelText("Approve at once from the user's current Robin Beacon address"));
  fireEvent.change(screen.getByPlaceholderText('Leave empty to allow every user'), { target: { value: 'a@example.test, b@example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
  await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
    scopes: ['approvals:request'], approvalSkipKnownAddress: true, approvalUsers: ['a@example.test', 'b@example.test'],
  })));
});
it('lets an administrator allow another user to sign in without Beacon approval', async () => {
  const admin = (id: number, name: string) => ({
    id, uid: `uid-${id}`, name, email: `${name.toLowerCase()}@example.test`, role: 'viewer', allowedCidrs: [],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', lastLogin: null, disabled: false,
  });
  api.admins.mockResolvedValue({ success: true, data: [admin(1, 'Me'), admin(2, 'Jane')], pagination: { page: 1, limit: 50, total: 2, totalPages: 1 } });
  api.allow.mockResolvedValue({ success: true, data: { until: '2026-12-09T23:00:00Z' } });
  render(<MemoryRouter initialEntries={['/administration/access?tab=admins']}><AdminsPage /></MemoryRouter>);
  const buttons = await screen.findAllByTitle('Allow sign-in without Beacon approval');
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(api.allow).toHaveBeenCalledWith(2));
  expect(await screen.findByText(/Jane can sign in and add one Robin Beacon device without approval until/)).toBeInTheDocument();
});
