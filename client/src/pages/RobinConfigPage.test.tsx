import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RobinConfigPage } from './RobinConfigPage';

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
}));

vi.mock('../api/client', () => ({
  robinConfigApi: {
    getFiles,
    getServerIds,
    getFile,
    getClamavLink,
    setClamavLink,
    reload,
    runtimeStatus,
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

    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);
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

    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);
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

    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);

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

    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);

    expect(await screen.findByText('Linked endpoint:', { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(getFile).toHaveBeenCalledWith('server.json5', 'default'));
    expect(screen.queryByText(/takes streams up to/)).not.toBeInTheDocument();
  });

  it('does not mistake an old successful HTTP response for an applied configuration', async () => {
    reload.mockResolvedValueOnce({ data: { status: 'success' } });
    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);
    const sync = await screen.findByRole('button', { name: 'Sync now' });
    await waitFor(() => expect(sync).not.toBeDisabled());
    fireEvent.click(sync);
    expect(await screen.findByText('Robin did not confirm configuration application.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('unknown');
  });

  it('uses a separate fleet target and surfaces snapshot-only restart requirements', async () => {
    reload.mockResolvedValueOnce({ data: { applied: true, restartRequired: true, scope: 'configuration-snapshot' } });
    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);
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
    render(<MemoryRouter><RobinConfigPage /></MemoryRouter>);
    const check = await screen.findByRole('button', { name: 'Check runtime' });
    await waitFor(() => expect(check).not.toBeDisabled());
    fireEvent.click(check);
    expect(await screen.findByText(/fixture-hash/)).toBeInTheDocument();
    expect(runtimeStatus).toHaveBeenCalledWith('default');
    expect(screen.getByRole('status')).toHaveTextContent('unknown');
  });

  it('prefers server.json5 on first load and uses typed forms for users, proxy, stalwart, and vault', async () => {
    render(
      <MemoryRouter>
        <RobinConfigPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('General settings')).toBeInTheDocument();
    expect(getFile).toHaveBeenCalledWith('server.json5', 'default');

    fireEvent.click(screen.getByRole('button', { name: 'Users' }));
    expect(await screen.findByText('Static test users')).toBeInTheDocument();
    expect(screen.queryByText('Edit the raw JSON configuration below. Changes are validated in real-time.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Proxy' }));
    expect(await screen.findByText('Proxy mode')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Stalwart' }));
    expect(await screen.findByText('Stalwart backend')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Vault' }));
    expect(await screen.findByText('Vault integration')).toBeInTheDocument();
    expect(screen.queryByText('Edit the raw JSON configuration below. Changes are validated in real-time.')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(getFile).toHaveBeenCalledWith('users.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('proxy.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('stalwart.json5', 'default');
      expect(getFile).toHaveBeenCalledWith('vault.json5', 'default');
    });
  });
});
