import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../api/client';
import { UsersPage } from './Users';

const { schema, list, create, update, remove, confirm } = vi.hoisted(() => ({
  schema: vi.fn(), list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), confirm: vi.fn(),
}));
vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal<typeof import('../api/client')>(),
  usersApi: { schema, list, create, update, delete: remove },
}));
vi.mock('../hooks/useAuth', () => ({ useCanEdit: () => true }));
vi.mock('../context/ConfirmContext', () => ({ useConfirm: () => confirm }));
beforeEach(() => {
  vi.clearAllMocks();
  schema.mockResolvedValue({ data: { columns: ['id', 'email'], knownOptional: [], extraColumns: [] } });
  list.mockResolvedValue({ data: [], pagination: { total: 0, totalPages: 1 } });
  create.mockResolvedValue({ success: true });
});
afterEach(cleanup);

describe('schema-aware mailbox forms', () => {
  it('does not offer or send UID/GID when the backend has no such columns', async () => {
    render(<MemoryRouter><UsersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    expect(screen.queryByRole('spinbutton', { name: 'UID' })).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: 'GID' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'person@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'testPassword123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('person@example.test', 'testPassword123', undefined, undefined));
  });

  it('preserves zero values for supported UID/GID columns', async () => {
    schema.mockResolvedValue({ data: { columns: ['id', 'email', 'uid', 'gid'], knownOptional: ['uid', 'gid'], extraColumns: [] } });
    render(<MemoryRouter><UsersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'person@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'testPassword123' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'UID' }), { target: { value: '0' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'GID' }), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('person@example.test', 'testPassword123', 0, 0));
  });

  it('distinguishes changing a mailbox password from terminating sessions or granting send-as', async () => {
    list.mockResolvedValue({ data: [{ id: 1, email: 'person@example.test' }], pagination: { total: 1, totalPages: 1 } });
    render(<MemoryRouter><UsersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByTitle('Edit'));
    expect(screen.getByText(/Password changes do not disconnect/)).toBeInTheDocument();
    expect(screen.getByText(/Cached authentication may require backend/)).toBeInTheDocument();
    expect(screen.getByText(/Creating or renaming an account does not grant send-as/)).toBeInTheDocument();
  });

  it('shows what the server says a rename or a delete left behind', async () => {
    list.mockResolvedValue({ data: [{ id: 1, email: 'person@example.test' }], pagination: { total: 1, totalPages: 1 } });
    update.mockResolvedValue({ success: true, message: 'Stored mail was not renamed.' });
    remove.mockResolvedValue({ success: true, message: 'Stored mail was not deleted.' });
    confirm.mockResolvedValue(true);
    render(<MemoryRouter><UsersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByTitle('Edit'));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'renamed@example.test' } });
    fireEvent.submit(screen.getByLabelText('Email').closest('form') as HTMLFormElement);
    expect(await screen.findByText('Stored mail was not renamed.')).toBeInTheDocument();

    fireEvent.click(await screen.findByTitle('Delete'));
    expect(await screen.findByText('Stored mail was not deleted.')).toBeInTheDocument();
    expect(screen.queryByText('Stored mail was not renamed.')).not.toBeInTheDocument();
  });

  it("shows why an administrator's mailbox cannot be renamed", async () => {
    list.mockResolvedValue({ data: [{ id: 1, email: 'admin@example.test' }], pagination: { total: 1, totalPages: 1 } });
    update.mockRejectedValue(new ApiError('Only an administrator can change it.', 403));
    render(<MemoryRouter><UsersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByTitle('Edit'));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'renamed@example.test' } });
    fireEvent.submit(screen.getByLabelText('Email').closest('form') as HTMLFormElement);
    expect(await screen.findByText('Only an administrator can change it.')).toBeInTheDocument();
  });
});
