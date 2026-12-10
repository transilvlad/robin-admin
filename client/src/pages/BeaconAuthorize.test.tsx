import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaconAuthorizePage, parseBeaconAuthorization, validBeaconCallback } from './BeaconAuthorize';

const { authorize, authorizeApproval } = vi.hoisted(() => ({ authorize: vi.fn(), authorizeApproval: vi.fn() }));
vi.mock('../api/client', () => ({ beaconApi: { authorize, authorizeApproval } }));
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { name: 'Jane', email: 'jane@example.test' } }),
}));

const state = 's'.repeat(43);
const code = 'c'.repeat(43);
function parameters() {
  return new URLSearchParams({
    name: 'Jane laptop',
    platform: 'linux',
    arch: 'amd64',
    app_version: '1.0.0',
    redirect_uri: 'http://127.0.0.1:49152/callback',
    state,
    code_challenge: 'p'.repeat(43),
  });
}

describe('Beacon authorization', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('only accepts literal loopback callbacks and unambiguous parameters', () => {
    const valid = parameters();
    expect(parseBeaconAuthorization(valid)?.name).toBe('Jane laptop');
    valid.set('redirect_uri', 'http://evil.example:49152/callback');
    expect(parseBeaconAuthorization(valid)).toBeNull();
    valid.set('redirect_uri', 'http://127.0.0.1:49152/callback');
    valid.append('state', state);
    expect(parseBeaconAuthorization(valid)).toBeNull();
  });

  it('accepts only a matching callback and authorization state', () => {
    const authorization = parseBeaconAuthorization(parameters())!;
    expect(validBeaconCallback(`http://127.0.0.1:49152/callback?code=${code}&state=${state}`, authorization)).toBe(true);
    expect(validBeaconCallback(`http://127.0.0.1:49153/callback?code=${code}&state=${state}`, authorization)).toBe(false);
    expect(validBeaconCallback(`http://127.0.0.1:49152/callback?code=${code}&state=wrong`, authorization)).toBe(false);
    expect(validBeaconCallback(`http://127.0.0.1:49152/callback?code=${code}&state=${state}&next=x`, authorization)).toBe(false);
  });

  it('shows the signed-in account and does not navigate to an invalid server response', async () => {
    authorize.mockResolvedValue({ data: { redirectTo: `https://evil.example/callback?code=${code}&state=${state}` } });
    render(<MemoryRouter initialEntries={[`/beacon/authorize?${parameters()}`]}><BeaconAuthorizePage /></MemoryRouter>);
    expect(screen.getByText('Jane laptop')).toBeInTheDocument();
    expect(screen.getByText('Jane (jane@example.test)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve device' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid device callback');
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ name: 'Jane laptop', state }));
  });

  it('waits for an existing device to approve the new one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    authorize
      .mockResolvedValueOnce({ data: { approval: { id, number: 420815, expiresAt: new Date().toISOString() } } })
      .mockResolvedValueOnce({ data: { redirectTo: `https://evil.example/callback?code=${code}&state=${state}` } });
    let decide: (value: unknown) => void = () => undefined;
    authorizeApproval.mockResolvedValueOnce({ data: { status: 'pending' } })
      .mockReturnValueOnce(new Promise(resolve => { decide = resolve; }));
    render(<MemoryRouter initialEntries={[`/beacon/authorize?${parameters()}`]}><BeaconAuthorizePage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Approve device' }));
    expect(await screen.findByLabelText('Approval number')).toHaveTextContent('420 815');
    decide({ data: { status: 'approved' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid device callback');
    expect(authorizeApproval).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Jane laptop' }), id);
  });

  it('stops when the new device is not approved', async () => {
    authorize.mockResolvedValueOnce({ data: { approval: { id: 'x', number: 700001, expiresAt: new Date().toISOString() } } });
    authorizeApproval.mockResolvedValueOnce({ data: { status: 'denied' } });
    render(<MemoryRouter initialEntries={[`/beacon/authorize?${parameters()}`]}><BeaconAuthorizePage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Approve device' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('was not approved');
    expect(authorize).toHaveBeenCalledTimes(1);
  });
});
