import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueuePage } from './Queue';
import { ApiError } from '../api/client';

const { list, getStats, bulkBounce, bulkDelete, nodes, services } = vi.hoisted(() => ({
  list: vi.fn(),
  getStats: vi.fn(),
  bulkBounce: vi.fn(),
  bulkDelete: vi.fn(),
  nodes: vi.fn(),
  services: { selected: { serviceId: 'robin1', name: 'Robin', serviceType: 'robin' } },
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  queueApi: { list, getStats, bulkBounce, bulkDelete, nodes },
  fleetServicesApi: {},
}));

vi.mock('../hooks/useAuth', () => ({ useCanEdit: () => true, useIsAdmin: () => false }));
vi.mock('../context/ConfirmContext', () => ({ useConfirm: () => async () => true }));
vi.mock('../context/ServiceContext', () => ({
  useServices: () => ({ selectedRobinService: services.selected }),
}));
vi.mock('../components/fleet/PageServiceSelector', () => ({
  PageServiceSelector: () => <div data-testid="selector" />,
}));
vi.mock('../constants/appIcons', () => ({ appIcons: new Proxy({}, { get: () => () => null }) }));

const ITEM = {
  uid: 'q-1', state: 'DEAD', ownerNode: 'mta-2', protocol: 'esmtp', retryCount: 3,
  createdAtEpochSeconds: 1_765_000_000, lastError: 'boom',
};

describe('QueuePage', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    services.selected = { serviceId: 'robin1', name: 'Robin', serviceType: 'robin' };
    list.mockResolvedValue({ data: [ITEM, { ...ITEM, uid: 'q-2', ownerNode: null }], pagination: { page: 1, totalPages: 1, total: 2 } });
    getStats.mockResolvedValue({ data: { total: 7, byState: { READY: 2, DEAD: 5 }, nodeId: 'mta-1', backend: 'PostgreSQL' } });
    nodes.mockResolvedValue({ data: { services: [], owners: null } });
  });

  it('filters by state with tabs that show per-state counts, through the chosen service', async () => {
    render(<MemoryRouter><QueuePage /></MemoryRouter>);

    const dead = await screen.findByRole('button', { name: 'Dead (5)' });
    expect(screen.getByRole('button', { name: 'Ready (2)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Claimed' })).toBeInTheDocument();
    expect(getStats).toHaveBeenCalledWith('robin1');

    fireEvent.click(dead);
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(1, 50, { state: 'DEAD', search: undefined }, 'robin1'));
    expect(dead).toHaveAttribute('aria-pressed', 'true');
  });

  it('says why the queue could not be read', async () => {
    list.mockRejectedValue(new ApiError('Robin did not answer with a JSON queue list; it may predate the queue API', 502));
    render(<MemoryRouter><QueuePage /></MemoryRouter>);

    expect(await screen.findByText('Robin did not answer with a JSON queue list; it may predate the queue API')).toBeInTheDocument();
  });

  it("does not show one service's items under another whose queue cannot be read", async () => {
    const view = render(<MemoryRouter><QueuePage /></MemoryRouter>);
    await screen.findByText('q-1');

    list.mockRejectedValue(new ApiError('Robin MTA API is unavailable', 503));
    services.selected = { serviceId: 'robin2', name: 'Robin west', serviceType: 'robin' };
    view.rerender(<MemoryRouter><QueuePage /></MemoryRouter>);

    expect(await screen.findByText('Robin MTA API is unavailable')).toBeInTheDocument();
    expect(screen.queryByText('q-1')).not.toBeInTheDocument();
  });

  it('searches as you type, without a submit button', async () => {
    render(<MemoryRouter><QueuePage /></MemoryRouter>);
    await screen.findByText('q-1');
    expect(screen.queryByRole('button', { name: 'Search' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Queue or session ID'), { target: { value: 'sess-9' } });
    await waitFor(() => expect(list).toHaveBeenLastCalledWith(1, 50, { state: undefined, search: 'sess-9' }, 'robin1'));
  });

  it("shows each item's owner node and its time from Robin's seconds", async () => {
    render(<MemoryRouter><QueuePage /></MemoryRouter>);

    expect(await screen.findByText('mta-2')).toBeInTheDocument();
    expect(screen.getAllByText(new Date(1_765_000_000_000).toLocaleString())).toHaveLength(2);
  });

  it('reports items bounced through their owner node, and those that were not', async () => {
    bulkBounce.mockResolvedValueOnce({
      data: {
        bouncedCount: 2, notReady: ['q-9'], notNotified: [], forwarded: { 'robin-west': 1 },
        notForwarded: [{ uid: 'q-2', nodeId: 'mta-9', reason: 'no enabled Robin service runs this node' }],
      },
    });
    render(<MemoryRouter><QueuePage /></MemoryRouter>);
    await screen.findByText('q-1');

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByText('Bounce', { selector: 'button' }));

    expect(await screen.findByText('Bounced 2 items (1 through robin-west)')).toBeInTheDocument();
    expect(screen.getByText('1 item not bounced, owned by mta-9: no enabled Robin service runs this node. '
      + '1 item not bounced: being delivered, dead or gone')).toBeInTheDocument();
    expect(bulkBounce).toHaveBeenCalledWith(['q-1', 'q-2'], 'robin1');

    // A later read of the queue does not clear what the bounce left undone.
    const reads = list.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByText(/1 item not bounced, owned by mta-9/)).toBeInTheDocument();
  });

  it('reports items not deleted while a worker delivers them', async () => {
    bulkDelete.mockResolvedValueOnce({ data: { deletedCount: 1, notReady: ['q-2'] } });
    render(<MemoryRouter><QueuePage /></MemoryRouter>);
    await screen.findByText('q-1');

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByText('Delete', { selector: 'button' }));

    expect(await screen.findByText('Deleted 1 item')).toBeInTheDocument();
    expect(screen.getByText('1 item not deleted: being delivered')).toBeInTheDocument();
    expect(bulkDelete).toHaveBeenCalledWith(['q-1', 'q-2'], 'robin1');
  });

  it('marks items Robin cannot read and counts those a bounce or delete leaves', async () => {
    list.mockResolvedValue({ data: [ITEM, { ...ITEM, uid: 'q-2', unreadable: true }], pagination: { page: 1, totalPages: 1, total: 2 } });
    bulkBounce.mockResolvedValueOnce({ data: { bouncedCount: 1, notReady: [], notNotified: [], unreadable: ['q-2'], forwarded: {}, notForwarded: [] } });
    bulkDelete.mockResolvedValueOnce({ data: { deletedCount: 1, notReady: [], unreadable: ['q-2'] } });
    render(<MemoryRouter><QueuePage /></MemoryRouter>);
    await screen.findByText('q-1');
    expect(screen.getAllByText('Unreadable')).toHaveLength(1);

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByText('Bounce', { selector: 'button' }));
    expect(await screen.findByText('1 item not bounced: Robin cannot read the stored message')).toBeInTheDocument();

    await waitFor(() => expect(screen.getAllByRole('checkbox')[0]).toBeEnabled());
    if (!screen.queryByText('Delete', { selector: 'button' })) fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(await screen.findByText('Delete', { selector: 'button' }));
    expect(await screen.findByText('1 item not deleted: Robin cannot read the stored message')).toBeInTheDocument();
  });
});
