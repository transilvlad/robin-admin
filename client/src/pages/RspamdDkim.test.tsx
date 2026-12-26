import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RspamdDkimPage } from './RspamdDkim';

const { api, confirmMock, servicesState } = vi.hoisted(() => ({
  servicesState: { selectedRspamdService: { serviceId: 'rspamd', name: 'Rspamd' }, rspamdServices: [{ serviceId: 'rspamd', name: 'Rspamd' }] },
  api: {
    listDomains: vi.fn(),
    listSelectors: vi.fn(),
    createDomain: vi.fn(),
    updateDomain: vi.fn(),
    createKey: vi.fn(),
    importKey: vi.fn(),
    rotateKey: vi.fn(),
    revokeSelector: vi.fn(),
    checkSelector: vi.fn(),
    promoteSelector: vi.fn(),
    getSigningStats: vi.fn(),
  },
  confirmMock: vi.fn(),
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  rspamdApi: api,
}));

vi.mock('../context/ConfirmContext', () => ({ useConfirm: () => confirmMock }));

vi.mock('../context/ServiceContext', () => ({
  useServices: () => servicesState,
}));

vi.mock('../components/fleet/PageServiceSelector', () => ({
  PageServiceSelector: () => <div />,
}));

vi.mock('../components/ui/Button', () => ({
  Button: ({ children, onClick, isLoading, disabled }: any) => (
    <button type="button" onClick={onClick} disabled={disabled || isLoading}>{children}</button>
  ),
}));

vi.mock('../components/ui/Input', () => ({
  Input: ({ label, value, onChange }: any) => <input aria-label={label} value={value ?? ''} onChange={onChange} />,
}));

vi.mock('../components/ui/PageHeader', () => ({
  PageHeader: ({ title, actions }: any) => <div><h1>{title}</h1>{actions}</div>,
}));

vi.mock('../constants/appIcons', () => ({
  appIcons: new Proxy({}, { get: () => () => null }),
}));

const domain = {
  id: 7,
  domain: 'example.test',
  signDomain: 'example.test',
  enabled: true,
  autoRotateEnabled: true,
  rotateIntervalDays: 90,
  retainOldDays: 30,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  activeSelector: '20261101',
  activeSelectorActivatedAt: '2026-11-01T00:00:00Z',
  stagedSelector: '20261218',
};

function selector(overrides: Record<string, unknown>) {
  return {
    id: 1,
    domainId: 7,
    selector: '20261101',
    publicKeyTxt: 'v=DKIM1; k=rsa; p=ACTIVE',
    publicKeyP: 'ACTIVE',
    algorithm: 'rsa',
    keyBits: 2048,
    state: 'active',
    hasPrivateKey: true,
    activatedAt: '2026-11-01T00:00:00Z',
    retiredAt: null,
    purgeAfter: null,
    privateKeyDeletedAt: null,
    dnsVerifiedAt: null,
    deliveredAt: null,
    createdAt: '2026-11-01T00:00:00Z',
    delivery: null,
    ...overrides,
  };
}

const staged = selector({
  id: 2,
  selector: '20261218',
  publicKeyTxt: 'v=DKIM1; k=rsa; p=STAGED',
  state: 'staged',
  activatedAt: null,
  dnsVerifiedAt: null,
  delivery: { mode: 'agent', delivered: false, pending: ['Robin edge'] },
});

beforeEach(() => {
  vi.clearAllMocks();
  api.listDomains.mockResolvedValue({ success: true, data: [domain] });
  api.listSelectors.mockResolvedValue({ success: true, data: [staged, selector({})] });
  api.getSigningStats.mockResolvedValue({ success: true, data: [] });
});

afterEach(() => cleanup());

describe('RspamdDkimPage staged keys', () => {
  it('shows a staged key with its TXT record and what it still waits for', async () => {
    render(<RspamdDkimPage />);

    const waiting = await screen.findByRole('list', { name: 'Waiting for 20261218' });
    expect(within(waiting).getByText(/TXT record not found yet at 20261218\._domainkey\.example\.test/)).toBeTruthy();
    expect(within(waiting).getByText(/Key not applied yet on Robin edge/)).toBeTruthy();
    expect(screen.getByText('v=DKIM1; k=rsa; p=STAGED')).toBeTruthy();
    expect(screen.getByText(/the active key signs until this one is promoted/)).toBeTruthy();
    // Only one key may be staged at a time.
    expect((screen.getByRole('button', { name: /Generate replacement key/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says when a key waits for an Rspamd service and what to do without an agent there', async () => {
    api.listSelectors.mockResolvedValue({
      success: true,
      data: [{ ...staged, delivery: { mode: 'agent', delivered: false, pending: ['Robin edge', 'Rspamd'] } }, selector({})],
    });
    render(<RspamdDkimPage />);

    const waiting = await screen.findByRole('list', { name: 'Waiting for 20261218' });
    expect(within(waiting).getByText(/Key not applied yet on Robin edge, Rspamd/)).toBeTruthy();
    expect(within(waiting).getByText(/put the key there by hand, then promote it/)).toBeTruthy();
  });

  it('says why a key waits instead of naming a signer nobody knows', async () => {
    api.listSelectors.mockResolvedValue({
      success: true,
      data: [{
        ...staged,
        delivery: { mode: 'direct', delivered: false, pending: ['a DKIM signer (none is known)'], reason: 'No Robin or Rspamd is known to sign.' },
      }, selector({})],
    });
    render(<RspamdDkimPage />);

    const waiting = await screen.findByRole('list', { name: 'Waiting for 20261218' });
    expect(within(waiting).getByText('Waiting: No Robin or Rspamd is known to sign.')).toBeTruthy();
    expect(within(waiting).queryByText(/not applied yet/)).toBeNull();
  });

  it('names the service a reason is about', async () => {
    api.listSelectors.mockResolvedValue({
      success: true,
      data: [{
        ...staged,
        delivery: { mode: 'agent', delivered: false, pending: ['Rspamd'], reason: 'Robin Admin does not manage its signing.' },
      }, selector({})],
    });
    render(<RspamdDkimPage />);

    const waiting = await screen.findByRole('list', { name: 'Waiting for 20261218' });
    expect(within(waiting).getByText('Waiting: Rspamd. Robin Admin does not manage its signing.')).toBeTruthy();
    expect(within(waiting).queryByText(/put the key there by hand, then promote it/)).toBeNull();
  });

  it('promotes anyway only after the operator confirms, naming what is unconfirmed', async () => {
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.promoteSelector.mockResolvedValue({ success: true, data: { ...staged, state: 'active' } });
    render(<RspamdDkimPage />);

    const promote = await screen.findByRole('button', { name: /Promote anyway/ });
    fireEvent.click(promote);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock.mock.calls[0][0]).toContain('has not found the TXT record at 20261218._domainkey.example.test');
    expect(confirmMock.mock.calls[0][0]).toContain('has not reached Robin edge');
    expect(api.promoteSelector).not.toHaveBeenCalled();

    fireEvent.click(promote);
    await waitFor(() => expect(api.promoteSelector).toHaveBeenCalledWith(2));
  });

  it("shows the last day's signing for a domain, and unknown rather than zero when no Robin reported it", async () => {
    api.getSigningStats.mockResolvedValue({
      success: true,
      data: [{ domainId: domain.id, signed: 1200, failures: 4, failuresByReason: { key_missing: 2, key_unauthorized: 1, lookup_failed: 1, signer_failed: 0 } }],
    });
    render(<RspamdDkimPage />);

    expect(await screen.findByText('1,200')).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
    expect(screen.getByText(/key missing or invalid: 2, API key refused: 1, key lookup failed: 1\)/)).toBeTruthy();

    cleanup();
    api.getSigningStats.mockRejectedValue(new Error('down'));
    render(<RspamdDkimPage />);
    await waitFor(() => expect(screen.getAllByText('unknown')).toHaveLength(2));
  });

  it('warns about an active key Robin Admin does not hold', async () => {
    api.listSelectors.mockResolvedValue({ success: true, data: [selector({ hasPrivateKey: false })] });
    render(<RspamdDkimPage />);

    expect(await screen.findByText(/does not hold this key's private key/)).toBeTruthy();
  });
});
