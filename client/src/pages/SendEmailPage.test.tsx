import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SendEmailPage } from './SendEmailPage';

const { robinConfigGet, useServicesMock, fetchMock, auth } = vi.hoisted(() => ({
  auth: { canEdit: true },
  robinConfigGet: vi.fn(),
  useServicesMock: vi.fn(),
  fetchMock: vi.fn(),
}));

// The real request helper runs, so the test sees the headers the server checks.
vi.mock('../api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/client')>(),
  robinConfigApi: {
    get: robinConfigGet,
  },
}));

vi.mock('../hooks/useAuth', () => ({ useCanEdit: () => auth.canEdit }));

vi.mock('../context/ServiceContext', () => ({
  useServices: () => useServicesMock(),
}));

vi.mock('../components/fleet/PageServiceSelector', () => ({
  PageServiceSelector: () => <div data-testid="page-instance-selector" />,
}));

vi.mock('../components/ui/PageHeader', () => ({
  PageHeader: ({ title, description, actions }: any) => (
    <div>
      <h1>{title}</h1>
      <div>{description}</div>
      <div>{actions}</div>
    </div>
  ),
}));

vi.mock('../constants/appIcons', () => ({
  appIcons: new Proxy({}, { get: () => () => null }),
}));

function buildServicesState(selected = true) {
  return {
    selectedRobinService: selected ? {
      id: 1,
      serviceId: 'robin-east',
      serviceType: 'robin',
      name: 'Robin East',
      description: null,
      apiUrl: 'http://robin-east:8080',
      healthUrl: 'http://robin-east:8080/health',
      metricsUrl: 'http://robin-east:8080/metrics',
      controllerUrl: null,
      normalUrl: null,
      enabled: true,
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-02T00:00:00.000Z',
    } : null,
  };
}

describe('SendEmailPage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    auth.canEdit = true;
    vi.stubGlobal('fetch', fetchMock);
    robinConfigGet.mockResolvedValue({ data: null });
    fetchMock.mockImplementation(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/auth/csrf')
        ? { success: true, data: { csrfToken: 'csrf-test-token' } }
        : { success: true, data: { queued: true } },
    )));
    useServicesMock.mockReturnValue(buildServicesState(true));
  });

  it('shows an empty state when no enabled Robin service is selected', async () => {
    useServicesMock.mockReturnValue(buildServicesState(false));

    render(<SendEmailPage />);

    expect(await screen.findByText('No enabled Robin service is currently selected.')).toBeInTheDocument();
  });

  it('does not offer sending to a viewer, whom the server refuses', async () => {
    auth.canEdit = false;
    render(<SendEmailPage />);

    expect(await screen.findByText('Sending needs the editor role.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /send email/i })).toBeDisabled();
  });

  it('includes the selected Robin service id when queueing a delivery test', async () => {
    render(<SendEmailPage />);

    fireEvent.change(await screen.findByLabelText('Mail from'), { target: { value: 'sender@example.test' } });
    fireEvent.change(screen.getByLabelText('Recipients'), { target: { value: 'recipient@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: /send email/i }));

    expect(await screen.findByText('Email queued successfully!')).toBeInTheDocument();

    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [string, RequestInit];
    expect(url).toMatch(/\/robin\/send$/);
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-test-token');
    expect(JSON.parse(String(init.body))).toMatchObject({
      serviceId: 'robin-east',
      envelopes: [{
        mail: 'sender@example.test',
        rcpt: ['recipient@example.test'],
      }],
    });
  });
});
