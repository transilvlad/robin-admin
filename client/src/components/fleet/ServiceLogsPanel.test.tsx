import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewPreferenceScope } from '../../hooks/useViewPreference';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ServiceLogsPanel } from './ServiceLogsPanel';

const { logsGet, configGet, features } = vi.hoisted(() => ({
  logsGet: vi.fn(),
  configGet: vi.fn(),
  features: { logs: false },
}));

vi.mock('../../context/FeaturesContext', () => ({
  useFeatures: () => ({ features }),
}));

vi.mock('../../api/client', () => ({
  ApiError: class ApiError extends Error {},
  logsApi: { get: logsGet },
  configApi: { get: configGet },
}));

vi.mock('../ui/Button', () => ({
  Button: ({ children, onClick, disabled }: any) => (
    <button type="button" onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));

describe('ServiceLogsPanel', () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
    configGet.mockResolvedValue({ data: { logDefaultLines: 200, logMaxLines: 1000 } });
    features.logs = false;
  });

  it('links to Logs search for the service when Logs is enabled', async () => {
    features.logs = true;
    logsGet.mockResolvedValue({ data: { serviceType: 'dovecot', serviceId: 'suite dovecot', available: true, source: 'agent', lines: ['x'] } });

    render(<MemoryRouter><ServiceLogsPanel serviceType="dovecot" serviceId="suite dovecot" /></MemoryRouter>);

    const link = await screen.findByRole('link', { name: /Search history/ });
    expect(link).toHaveAttribute('href', '/logs?service=suite%20dovecot');
  });

  it('shows log lines when logs are available', async () => {
    logsGet.mockResolvedValue({ data: {
      serviceType: 'postfix',
      serviceId: 's1',
      available: true,
      source: 'journalctl -u postfix@-',
      lines: ['line one', 'line two'],
    } });

    render(<ServiceLogsPanel serviceType="postfix" serviceId="s1" />);

    expect(await screen.findByText(/line one/)).toBeInTheDocument();
    expect(screen.getByText(/journalctl -u postfix@-/)).toBeInTheDocument();
  });

  it('shows the unavailable message when logs are not available', async () => {
    logsGet.mockResolvedValue({ data: {
      serviceType: 'postfix',
      serviceId: 's1',
      available: false,
      source: '',
      lines: [],
      error: 'robin-admin is not co-located with this service',
    } });

    render(<ServiceLogsPanel serviceType="postfix" serviceId="s1" />);

    expect(await screen.findByText(/co-located/)).toBeInTheDocument();
  });

  it('clears the warning when rate limiting has stopped', async () => {
    logsGet.mockResolvedValue({ data: {
      serviceType: 'postfix', serviceId: 's1', available: true, source: 'agent', lines: [],
      counters: { read: 10, excluded: 0, masked: 0, truncated: 0, rateLimited: 3, rateLimitedCurrent: 0, shipped: 7, bytesShipped: 50, readLagMs: 0 },
    } });

    render(<ServiceLogsPanel serviceType="postfix" serviceId="s1" />);

    expect(await screen.findByText('No recent log lines.')).toBeInTheDocument();
    expect(screen.queryByText(/agent dropped lines/)).not.toBeInTheDocument();
  });
  it('remembers following and line count independently of fetching', async () => {
    logsGet.mockResolvedValue({ data: { available: true, lines: ['Saved log line'] } });
    const page = <ViewPreferenceScope value="reader"><ServiceLogsPanel serviceType="postgres" serviceId="pg1" /></ViewPreferenceScope>;
    const first = render(page);
    await screen.findByText('Saved log line');
    fireEvent.click(screen.getByLabelText('Follow latest'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Lines' }), { target: { value: '500' } });
    await waitFor(() => expect(logsGet).toHaveBeenLastCalledWith('postgres', 'pg1', 500));
    first.unmount();
    configGet.mockResolvedValue({ data: { logDefaultLines: 100, logMaxLines: 1000 } });
    render(page);
    await screen.findByText('Saved log line');
    expect(screen.getByLabelText('Follow latest')).not.toBeChecked();
    expect(screen.getByLabelText('Auto refresh')).toHaveValue('0');
    expect(screen.getByRole('combobox', { name: 'Lines' })).toHaveValue('500');
  });

  it('ignores a late response from the previously selected service', async () => {
    let finish!: (value: { data: { available: boolean; lines: string[] } }) => void;
    logsGet.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue({ data: { available: true, lines: ['Current service log'] } });
    const first = render(<ServiceLogsPanel serviceType="postgres" serviceId="pg1" />);
    await waitFor(() => expect(logsGet).toHaveBeenCalledTimes(1));
    first.rerender(<ServiceLogsPanel serviceType="postgres" serviceId="pg2" />);
    expect(logsGet).toHaveBeenCalledTimes(1);
    finish({ data: { available: true, lines: ['Obsolete service log'] } });
    expect(await screen.findByText('Current service log')).toBeInTheDocument();
    expect(screen.queryByText('Obsolete service log')).not.toBeInTheDocument();
    expect(logsGet).toHaveBeenLastCalledWith('postgres', 'pg2', 200);
  });

  it('fits a saved line count to the options allowed by the current configuration', async () => {
    localStorage.setItem('robin-admin.view.reader.service-logs.postgres.lines', '900');
    logsGet.mockResolvedValue({ data: { available: true, lines: ['Current log'] } });
    render(<ViewPreferenceScope value="reader"><ServiceLogsPanel serviceType="postgres" serviceId="pg1" /></ViewPreferenceScope>);
    await screen.findByText('Current log');
    expect(screen.getByRole('combobox', { name: 'Lines' })).toHaveValue('500');
    expect(logsGet).toHaveBeenLastCalledWith('postgres', 'pg1', 500);
  });

});
