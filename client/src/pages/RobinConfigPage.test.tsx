import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { ConfirmProvider } from '../context/ConfirmContext';
import { RobinConfigPage } from './RobinConfigPage';

const renderPage = () => render(<MemoryRouter><ConfirmProvider><RobinConfigPage /></ConfirmProvider></MemoryRouter>);

const {
  getFiles,
  getServerIds,
  getFile,
  getClamavLink,
  setClamavLink,
  getClamavConfig,
  useServicesMock,
  reload,
  runtimeStatus,
  update,
} = vi.hoisted(() => ({
  getFiles: vi.fn(),
  getServerIds: vi.fn(),
  getFile: vi.fn(),
  getClamavLink: vi.fn(),
  setClamavLink: vi.fn(),
  getClamavConfig: vi.fn(),
  useServicesMock: vi.fn(),
  reload: vi.fn(),
  runtimeStatus: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    constructor(message: string, public status = 400) {
      super(message);
    }
  },
  robinConfigApi: {
    getFiles,
    getServerIds,
    getFile,
    getClamavLink,
    setClamavLink,
    reload,
    runtimeStatus,
    update,
  },
  clamavApi: {
    getConfig: getClamavConfig,
  },
}));

vi.mock('../context/ServiceContext', () => ({
  useServices: () => useServicesMock(),
}));

describe('RobinConfigPage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();

    getFiles.mockResolvedValue({
      data: [
        { fileName: 'users.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
        { fileName: 'proxy.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
        { fileName: 'server.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
        { fileName: 'stalwart.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
        { fileName: 's3.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
        { fileName: 'vault.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' },
      ],
    });
    getServerIds.mockResolvedValue({ data: ['default'] });
    getFile.mockImplementation(async (fileName: string) => ({
      data: {
        fileName,
        base: { config: {}, updatedAt: '2024-01-01T00:00:00Z', sha256: 'base' },
        override: null,
      },
    }));
    getClamavLink.mockResolvedValue({ data: { serverId: 'default', serviceId: null, sourceServerId: null, inherited: false } });
    setClamavLink.mockResolvedValue({ data: { serverId: 'default', serviceId: null, sourceServerId: null, inherited: false } });
    getClamavConfig.mockResolvedValue({ data: null });
    useServicesMock.mockReturnValue({
      clamavServices: [],
      robinServices: [{ serviceId: 'fleet-west', name: 'West Robin' }],
    });
  });

  it('fills the ClamAV host and port from the address of the service it links, not where clamd listens', async () => {
    getFiles.mockResolvedValue({
      data: [{ fileName: 'clamav.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }],
    });
    getFile.mockResolvedValue({
      data: {
        fileName: 'clamav.json5',
        base: { config: { enabled: true, host: 'localhost', port: 3310 }, updatedAt: '2024-01-01T00:00:00Z', sha256: 'base' },
        override: null,
      },
    });
    useServicesMock.mockReturnValue({
      clamavServices: [{ serviceId: 'suite-clamav', name: 'Suite ClamAV' }],
      robinServices: [],
    });
    getClamavConfig.mockResolvedValue({
      data: { serviceId: 'suite-clamav', serviceName: 'Suite ClamAV', endpoint: { host: 'antivirus-backend', port: 3311 }, clamd: { tcpAddr: '', tcpPort: 3310 } },
    });

    renderPage();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Linked ClamAV service' }), { target: { value: 'suite-clamav' } });

    expect(await screen.findByDisplayValue('antivirus-backend')).toBeInTheDocument();
    expect(screen.getByDisplayValue('3311')).toBeInTheDocument();
    expect(screen.getByText('antivirus-backend:3311')).toBeInTheDocument();
    expect(getClamavConfig).toHaveBeenCalledWith('suite-clamav');
  });

  it('fills the host and port from the service linked last, whichever answers first', async () => {
    getFiles.mockResolvedValue({
      data: [{ fileName: 'clamav.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }],
    });
    getFile.mockResolvedValue({
      data: {
        fileName: 'clamav.json5',
        base: { config: { enabled: true, host: 'localhost', port: 3310 }, updatedAt: '2024-01-01T00:00:00Z', sha256: 'base' },
        override: null,
      },
    });
    useServicesMock.mockReturnValue({
      clamavServices: [{ serviceId: 'clamav-1', name: 'ClamAV 1' }, { serviceId: 'clamav-2', name: 'ClamAV 2' }],
      robinServices: [],
    });
    const answers = new Map<string, ((value: unknown) => void)[]>();
    getClamavConfig.mockImplementation((serviceId: string) => new Promise((resolve) => {
      answers.set(serviceId, [...(answers.get(serviceId) ?? []), resolve]);
    }));
    const answer = (serviceId: string) => answers.get(serviceId)?.forEach((resolve) => resolve({
      data: { serviceId, serviceName: serviceId, endpoint: { host: `${serviceId}-host`, port: 3310 }, clamd: { streamMaxLength: '25M' } },
    }));

    renderPage();
    const link = await screen.findByRole('combobox', { name: 'Linked ClamAV service' });
    fireEvent.change(link, { target: { value: 'clamav-1' } });
    fireEvent.change(link, { target: { value: 'clamav-2' } });

    await act(async () => answer('clamav-2'));
    expect(await screen.findByDisplayValue('clamav-2-host')).toBeInTheDocument();
    await act(async () => answer('clamav-1'));
    expect(screen.getByDisplayValue('clamav-2-host')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('clamav-1-host')).not.toBeInTheDocument();
  });

  it('warns when the linked ClamAV takes no stream larger than Robin\'s largest message', async () => {
    getFiles.mockResolvedValue({
      data: [{ fileName: 'clamav.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }],
    });
    getFile.mockImplementation(async (fileName: string) => ({
      data: {
        fileName,
        base: {
          config: fileName === 'server.json5'
            ? { smtpConfig: { messageSizeLimit: 20971520 }, submissionConfig: { messageSizeLimit: 10485760 } }
            : { enabled: true, host: 'localhost', port: 3310 },
          updatedAt: '2024-01-01T00:00:00Z',
          sha256: 'base',
        },
        override: null,
      },
    }));
    getClamavLink.mockResolvedValue({ data: { serverId: 'default', serviceId: 'suite-clamav', sourceServerId: null, inherited: false } });
    useServicesMock.mockReturnValue({ clamavServices: [{ serviceId: 'suite-clamav', name: 'Suite ClamAV' }], robinServices: [] });
    getClamavConfig.mockResolvedValue({
      data: { serviceId: 'suite-clamav', serviceName: 'Suite ClamAV', endpoint: { host: 'antivirus-backend', port: 3310 }, clamd: { streamMaxLength: '20M' } },
    });

    renderPage();

    expect(await screen.findByText(/takes streams up to 20M/)).toHaveTextContent('message size limit (20 MB)');
    expect(getFile).toHaveBeenCalledWith('server.json5', 'default');
  });

  it('does not warn when the linked ClamAV has room for Robin\'s largest message', async () => {
    getFiles.mockResolvedValue({
      data: [{ fileName: 'clamav.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }],
    });
    getFile.mockImplementation(async (fileName: string) => ({
      data: {
        fileName,
        base: { config: fileName === 'server.json5' ? { smtpConfig: { messageSizeLimit: 20971520 } } : { enabled: true }, updatedAt: '2024-01-01T00:00:00Z', sha256: 'base' },
        override: null,
      },
    }));
    getClamavLink.mockResolvedValue({ data: { serverId: 'default', serviceId: 'suite-clamav', sourceServerId: null, inherited: false } });
    useServicesMock.mockReturnValue({ clamavServices: [{ serviceId: 'suite-clamav', name: 'Suite ClamAV' }], robinServices: [] });
    getClamavConfig.mockResolvedValue({
      data: { serviceId: 'suite-clamav', serviceName: 'Suite ClamAV', endpoint: { host: 'antivirus-backend', port: 3310 }, clamd: { streamMaxLength: '25M' } },
    });

    renderPage();

    expect(await screen.findByText('Linked endpoint:', { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(getFile).toHaveBeenCalledWith('server.json5', 'default'));
    expect(screen.queryByText(/takes streams up to/)).not.toBeInTheDocument();
  });

  it('does not mistake an old successful HTTP response for an applied configuration', async () => {
    reload.mockResolvedValueOnce({ data: { status: 'success' } });
    renderPage();
    const sync = await screen.findByRole('button', { name: 'Sync now' });
    await waitFor(() => expect(sync).not.toBeDisabled());
    fireEvent.click(sync);
    expect(await screen.findByText('Robin did not confirm configuration application.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('unknown');
  });

  it('uses a separate fleet target and surfaces snapshot-only restart requirements', async () => {
    reload.mockResolvedValueOnce({ data: { applied: true, restartRequired: true, scope: 'configuration-snapshot' } });
    renderPage();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Reload target' }), { target: { value: 'fleet-west' } });
    const sync = screen.getByRole('button', { name: 'Sync now' });
    await waitFor(() => expect(sync).not.toBeDisabled());
    fireEvent.click(sync);
    await waitFor(() => expect(reload).toHaveBeenCalledWith('fleet-west'));
    expect(await screen.findByText(/No restart was performed/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('restart needed');
  });

  it('shows effective runtime fingerprints only after readback succeeds', async () => {
    runtimeStatus.mockResolvedValueOnce({ data: { loaded: { 'server.json5': 'fixture-hash' }, manualReloadAvailable: true } });
    renderPage();
    const check = await screen.findByRole('button', { name: 'Check runtime' });
    await waitFor(() => expect(check).not.toBeDisabled());
    fireEvent.click(check);
    expect(await screen.findByText(/fixture-hash/)).toBeInTheDocument();
    expect(runtimeStatus).toHaveBeenCalledWith('default');
    expect(screen.getByRole('status')).toHaveTextContent('unknown');
  });

  const rawFile = (fileName: string, sha256 = 'base') => ({
    data: { fileName, base: { config: { note: `${fileName} content` }, updatedAt: '2024-01-01T00:00:00Z', sha256 }, override: null },
  });
  const editRaw = async (value: string) => {
    const editor = await screen.findByRole('textbox', { name: '' });
    fireEvent.change(editor, { target: { value } });
  };

  it('keeps a late answer for one file out of the form of another', async () => {
    getFiles.mockResolvedValue({ data: ['a.json5', 'b.json5'].map((fileName) => ({ fileName, serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' })) });
    const answers = new Map<string, (value: unknown) => void>();
    getFile.mockImplementation((fileName: string) => new Promise((resolve) => answers.set(fileName, resolve)));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'b' }));
    await waitFor(() => expect(answers.has('b.json5')).toBe(true));

    await act(async () => answers.get('b.json5')?.(rawFile('b.json5')));
    expect(await screen.findByDisplayValue(/b\.json5 content/)).toBeInTheDocument();
    await act(async () => answers.get('a.json5')?.(rawFile('a.json5')));
    expect(screen.getByDisplayValue(/b\.json5 content/)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/a\.json5 content/)).not.toBeInTheDocument();
  });

  it('asks before another file replaces unsaved edits', async () => {
    getFiles.mockResolvedValue({ data: ['a.json5', 'b.json5'].map((fileName) => ({ fileName, serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' })) });
    getFile.mockImplementation(async (fileName: string) => rawFile(fileName));
    renderPage();
    await screen.findByDisplayValue(/a\.json5 content/);
    await editRaw('{"note":"typed"}');

    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByDisplayValue(/typed/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByDisplayValue(/b\.json5 content/)).toBeInTheDocument();
  });

  it('does not save the last valid text while the shown one is not valid', async () => {
    getFiles.mockResolvedValue({ data: [{ fileName: 'a.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }] });
    getFile.mockResolvedValue(rawFile('a.json5'));
    renderPage();
    await screen.findByDisplayValue(/a\.json5 content/);
    await editRaw('{"note":"typed"}');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    for (const text of ['{"note":', '[]', 'null']) {
      await editRaw(text);
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    }
  });

  it('keeps the edits when the stored file changed meanwhile, and overwrites only on request', async () => {
    getFiles.mockResolvedValue({ data: [{ fileName: 'a.json5', serverIds: ['default'], updatedAt: '2024-01-01T00:00:00Z' }] });
    getFile.mockResolvedValue(rawFile('a.json5', 'edited-version'));
    update.mockRejectedValueOnce(new ApiError('This file was changed by someone else since you opened it.', 409));
    renderPage();
    await screen.findByDisplayValue(/a\.json5 content/);
    await editRaw('{"note":"typed"}');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/changed by someone else/)).toHaveTextContent('Your edits are still in the form');
    expect(update).toHaveBeenLastCalledWith('default', 'a.json5', { note: 'typed' }, 'edited-version');
    expect(screen.getByDisplayValue(/typed/)).toBeInTheDocument();

    update.mockResolvedValueOnce({ data: { serverId: 'default', fileName: 'a.json5', config: { note: 'typed' }, updatedAt: '2024-01-02T00:00:00Z', sha256: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save mine over it' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/Configuration saved in the database/)).toBeInTheDocument();
    expect(update).toHaveBeenLastCalledWith('default', 'a.json5', { note: 'typed' }, undefined);
  });

  it('names the files and override settings Robin did not take over', async () => {
    reload.mockResolvedValueOnce({ data: { applied: true, sync: {
      skippedFiles: ['relay.json5 (no change)', 'bots.json5 (rejected payload)'],
      ignoredOverrides: { 'server.json5': ['nodeId', 'smtpConfig.unknown'] },
    } } });
    renderPage();
    const sync = await screen.findByRole('button', { name: 'Sync now' });
    await waitFor(() => expect(sync).not.toBeDisabled());
    fireEvent.click(sync);

    const problems = await screen.findByRole('alert');
    expect(problems).toHaveTextContent('bots.json5 (rejected payload)');
    expect(problems).toHaveTextContent('server.json5: nodeId, smtpConfig.unknown');
    expect(problems).not.toHaveTextContent('no change');
  });

  it('prefers server.json5 on first load and uses typed forms for users, proxy, stalwart, and vault', async () => {
    renderPage();

    expect(await screen.findByText('General settings')).toBeInTheDocument();
    expect(getFile).toHaveBeenCalledWith('server.json5', 'default');

    fireEvent.click(screen.getByRole('button', { name: 'Users' }));
    expect(await screen.findByText('Static test users')).toBeInTheDocument();
    expect(screen.queryByText('Edit the raw JSON configuration below. Changes are validated in real-time.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Proxy' }));
    expect(await screen.findByText('Proxy mode')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stalwart' }));
    expect(await screen.findByText('Stalwart backend')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'S3 storage' }));
    expect(await screen.findByText('Enable S3 storage')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Vault' }));
    expect(await screen.findByText('Vault integration')).toBeInTheDocument();
    expect(screen.queryByText('Edit the raw JSON configuration below. Changes are validated in real-time.')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(getFile).toHaveBeenCalledWith('users.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('proxy.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('stalwart.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('s3.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('vault.json5', 'default');
    });
  });
});
