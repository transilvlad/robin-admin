import { beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdminsPage } from './Admins';
const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), revoke: vi.fn(), admins: vi.fn() }));
vi.mock('../api/client', () => ({ ApiError: class ApiError extends Error {}, apiKeysApi: api, adminsApi: { list: api.admins } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, role: 'admin' } }) }));
vi.mock('../context/ConfirmContext', () => ({ useConfirm: () => vi.fn() }));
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
