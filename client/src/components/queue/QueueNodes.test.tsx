import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueueNodes } from './QueueNodes';
import type { QueueNode, QueueNodes as QueueNodesData } from '../../types';

const { nodes, adopt, update, admin } = vi.hoisted(() => ({
  nodes: vi.fn(),
  adopt: vi.fn(),
  update: vi.fn(),
  admin: { value: true },
}));

vi.mock('../../api/client', () => ({
  ApiError: class ApiError extends Error {},
  queueApi: { nodes, adopt },
  fleetServicesApi: { update },
}));

vi.mock('../../hooks/useAuth', () => ({ useIsAdmin: () => admin.value }));

const counts = { ready: 0, claimed: 0, dead: 0, active: 0 };

// Without a queue ID, as Robins reported before queue IDs.
function service(serviceId: string, nodeId: string | null, reachable = true, queueId: string | null = null): QueueNode {
  return {
    serviceId, name: `Robin ${serviceId}`, reachable, nodeId, queueId,
    backend: reachable ? 'PostgreSQL' : null, counts: reachable ? counts : null,
  };
}

function data(services: QueueNode[], rows: Record<string, { ready: number; claimed: number; dead: number }> | null): QueueNodesData {
  return { services, owners: rows ? [{ rows, queueId: null, observedAt: '2026-12-14T10:00:00Z', serviceId: services[0].serviceId }] : null };
}

type Rows = Record<string, { ready: number; claimed: number; dead: number }>;

const report = (serviceId: string, queueId: string | null, rows: Rows) => ({ rows, queueId, observedAt: '2026-12-14T10:00:00Z', serviceId });

const QUEUE_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const QUEUE_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const QUEUE_M = 'cccccccc-0000-4000-8000-000000000003';

// Two PostgreSQL queues, each with a Robin without a node ID, and a Robin on its own MapDB queue.
const twoClusters: QueueNodesData = {
  services: [
    service('a1', 'mta-a1', true, QUEUE_A), service('a2', 'mta-a2', true, QUEUE_A), service('a0', null, true, QUEUE_A),
    service('b1', 'mta-b1', true, QUEUE_B), service('b0', null, true, QUEUE_B), service('m1', null, true, QUEUE_M),
  ],
  owners: [
    report('a1', QUEUE_A, { 'mta-a1': { ready: 2, claimed: 0, dead: 0 }, 'mta-a2': { ready: 1, claimed: 0, dead: 0 }, none: { ready: 3, claimed: 0, dead: 0 } }),
    report('b1', QUEUE_B, { 'mta-b1': { ready: 4, claimed: 0, dead: 0 }, none: { ready: 5, claimed: 0, dead: 0 } }),
    report('m1', QUEUE_M, { none: { ready: 6, claimed: 0, dead: 0 } }),
  ],
};

function adoptResult(adoptedCount: number, extra: Partial<{ missingFiles: string[]; notReady: string[]; unreadable: string[] }> = {}) {
  return {
    data: {
      nodeId: 'mta-2', fromNode: 'mta-1', unowned: false, dryRun: false, adoptedCount,
      adopted: Array.from({ length: adoptedCount }, (_, i) => `q-${i}`), missingFiles: [], notReady: [], ...extra,
    },
  };
}

const row = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;

describe('QueueNodes', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    admin.value = true;
  });

  it('shows nothing while no node has an ID, as with one Robin on a queue without owners', async () => {
    nodes.mockResolvedValue({ data: data([service('east', null)], { none: { ready: 4, claimed: 0, dead: 0 } }) });
    const { container } = render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await waitFor(() => expect(nodes).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('lists the services, nodes no service runs, and rows no node owns, with what an admin can do with each', async () => {
    nodes.mockResolvedValue({
      data: data(
        [service('east', 'mta-1'), service('west', 'mta-2', false)],
        { 'mta-1': { ready: 5, claimed: 1, dead: 0 }, 'mta-2': { ready: 2, claimed: 0, dead: 1 }, 'mta-old': { ready: 3, claimed: 0, dead: 0 },
          none: { ready: 4, claimed: 0, dead: 0 } },
      ),
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-1');
    expect(within(row('mta-1')).getByText('Robin east')).toBeInTheDocument();
    expect(within(row('mta-1')).getByText('5')).toBeInTheDocument();
    expect(within(row('mta-1')).queryByRole('button')).not.toBeInTheDocument();
    expect(within(row('mta-2')).getByText('not answering')).toBeInTheDocument();
    expect(within(row('mta-2')).getByRole('button', { name: 'Retire' })).toBeInTheDocument();
    expect(within(row('mta-old')).getByText('No enabled service runs it')).toBeInTheDocument();
    expect(within(row('mta-old')).getByRole('button', { name: 'Retire' })).toBeInTheDocument();
    expect(within(row('No owner')).getByRole('button', { name: 'Adopt' })).toBeInTheDocument();
  });

  it("counts each service's node from its own report, so Robins on separate queues each show theirs", async () => {
    nodes.mockResolvedValue({
      data: {
        services: [service('east', 'mta-1'), service('north', 'mta-9'), service('south', 'mta-5')],
        owners: [
          { rows: { 'mta-9': { ready: 7, claimed: 0, dead: 0 } }, queueId: null, observedAt: '2026-12-14T10:01:00Z', serviceId: 'north' },
          { rows: { 'mta-1': { ready: 5, claimed: 1, dead: 0 }, 'mta-9': { ready: 6, claimed: 0, dead: 0 } },
            queueId: null, observedAt: '2026-12-14T10:00:00Z', serviceId: 'east' },
        ],
      },
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-1');
    expect(within(row('mta-1')).getByText('5')).toBeInTheDocument();
    expect(within(row('mta-9')).getByText('7')).toBeInTheDocument();
    // No report names south's node: its rows are not known, rather than none.
    expect(within(row('mta-5')).getAllByText('–')).toHaveLength(3);
  });

  it("shows no rows for a node its own report leaves out, though an older report still names it", async () => {
    nodes.mockResolvedValue({
      data: {
        services: [service('east', 'mta-1'), service('west', 'mta-2')],
        owners: [
          { rows: { 'mta-1': { ready: 4, claimed: 0, dead: 0 } }, queueId: null, observedAt: '2026-12-14T10:01:00Z', serviceId: 'west' },
          { rows: { 'mta-1': { ready: 4, claimed: 0, dead: 0 }, 'mta-2': { ready: 3, claimed: 0, dead: 0 } },
            queueId: null, observedAt: '2026-12-14T10:00:00Z', serviceId: 'east' },
        ],
      },
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-2');
    expect(within(row('mta-2')).getAllByText('0')).toHaveLength(3);
  });

  it('leaves out rows no node owns and nodes no service runs once they have no rows', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1')], {
        'mta-1': { ready: 2, claimed: 0, dead: 0 }, 'mta-old': { ready: 0, claimed: 0, dead: 0 }, none: { ready: 0, claimed: 0, dead: 0 },
      }),
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-1');
    expect(screen.queryByText('mta-old')).not.toBeInTheDocument();
    expect(screen.queryByText('No owner')).not.toBeInTheDocument();
  });

  it('offers no actions to those who are not admins', async () => {
    admin.value = false;
    nodes.mockResolvedValue({ data: data([service('east', 'mta-1')], { 'mta-old': { ready: 3, claimed: 0, dead: 0 }, none: { ready: 1, claimed: 0, dead: 0 } }) });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-old');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('retires a stopped node: checks first, adopts, then disables its service', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1', false), service('west', 'mta-2')], { 'mta-1': { ready: 3, claimed: 0, dead: 0 } }),
    });
    adopt.mockResolvedValueOnce({ data: { ...adoptResult(3).data, dryRun: true } }).mockResolvedValueOnce(adoptResult(3));
    update.mockResolvedValue({ data: {} });
    const onChanged = vi.fn();
    render(<QueueNodes refreshKey={1} onChanged={onChanged} />);

    fireEvent.click(await within(await screen.findByText('mta-1').then((cell) => cell.closest('tr') as HTMLElement)).findByRole('button', { name: 'Retire' }));

    expect(await screen.findByText("Robin west would take 3 rows from mta-1.")).toBeInTheDocument();
    expect(adopt).toHaveBeenCalledWith('west', { fromNode: 'mta-1' }, true);

    fireEvent.click(screen.getByRole('button', { name: 'Adopt 3 rows' }));
    expect(await screen.findByText('Robin west took 3 rows.')).toBeInTheDocument();
    expect(adopt).toHaveBeenLastCalledWith('west', { fromNode: 'mta-1' }, false);
    expect(onChanged).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Disable Robin east' }));
    expect(await screen.findByText('Robin east is disabled in Robin Admin.')).toBeInTheDocument();
    expect(update).toHaveBeenCalledWith('east', { enabled: false });
  });

  it('keeps the adoption result open when the reload after it fails', async () => {
    nodes.mockResolvedValueOnce({
      data: data([service('east', 'mta-1', false), service('west', 'mta-2')], { 'mta-1': { ready: 3, claimed: 0, dead: 0 } }),
    }).mockRejectedValue(new Error('down'));
    adopt.mockResolvedValueOnce({ data: { ...adoptResult(3).data, dryRun: true } }).mockResolvedValueOnce(adoptResult(3));
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    fireEvent.click(await within(await screen.findByText('mta-1').then((cell) => cell.closest('tr') as HTMLElement)).findByRole('button', { name: 'Retire' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Adopt 3 rows' }));

    expect(await screen.findByText('Failed to load the queue nodes')).toBeInTheDocument();
    expect(screen.getByText('Robin west took 3 rows.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable Robin east' })).toBeInTheDocument();
  });

  it('does not offer to disable a retired service while rows are left with its node', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1', false), service('west', 'mta-2')], { 'mta-1': { ready: 3, claimed: 0, dead: 0 } }),
    });
    adopt.mockResolvedValueOnce({ data: { ...adoptResult(2, { missingFiles: ['q-9'] }).data, dryRun: true } })
      .mockResolvedValueOnce(adoptResult(2, { missingFiles: ['q-9'] }));
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    fireEvent.click(await within(await screen.findByText('mta-1').then((cell) => cell.closest('tr') as HTMLElement)).findByRole('button', { name: 'Retire' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Adopt 2 rows' }));

    expect(await screen.findByText('Robin west took 2 rows.')).toBeInTheDocument();
    expect(screen.getByText(/1 row stays: their message files are not on Robin west/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Disable/ })).not.toBeInTheDocument();
  });

  it('says how many rows stay because Robin cannot read their messages', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1', false), service('west', 'mta-2')], { 'mta-1': { ready: 3, claimed: 0, dead: 0 } }),
    });
    adopt.mockResolvedValueOnce({ data: { ...adoptResult(2, { unreadable: ['q-9'] }).data, dryRun: true } })
      .mockResolvedValueOnce(adoptResult(2, { unreadable: ['q-9'] }));
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    fireEvent.click(await within(await screen.findByText('mta-1').then((cell) => cell.closest('tr') as HTMLElement)).findByRole('button', { name: 'Retire' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Adopt 2 rows' }));

    expect(await screen.findByText('Robin west took 2 rows.')).toBeInTheDocument();
    expect(screen.getByText(/1 row stays: Robin cannot read their stored messages/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Disable/ })).not.toBeInTheDocument();
  });

  it('adopts rows no node owns into the chosen node, and says when nothing can take them', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1'), service('west', 'mta-2')], { none: { ready: 4, claimed: 0, dead: 0 } }),
    });
    adopt.mockResolvedValue({ data: { ...adoptResult(4).data, unowned: true, fromNode: null, dryRun: true } });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Adopt' }));
    await screen.findByText('Robin east would take 4 rows that no node owns.');
    expect(adopt).toHaveBeenCalledWith('east', { unowned: true }, true);

    fireEvent.change(screen.getByLabelText('Receiving node'), { target: { value: 'west' } });
    await waitFor(() => expect(adopt).toHaveBeenLastCalledWith('west', { unowned: true }, true));
  });

  it('lists each queue apart, with the rows no node owns of each, and leaves out queues without nodes', async () => {
    nodes.mockResolvedValue({ data: twoClusters });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-a1');
    expect(screen.getByText('aaaaaaaa').closest('h3')).toHaveTextContent('Queue aaaaaaaa · Robin a1, Robin a2, Robin a0');
    expect(screen.getByText('bbbbbbbb').closest('h3')).toHaveTextContent('Queue bbbbbbbb · Robin b1, Robin b0');
    const unowned = screen.getAllByText('No owner').map((cell) => cell.closest('tr') as HTMLElement);
    expect(unowned).toHaveLength(2);
    expect(within(unowned[0]).getByText('3')).toBeInTheDocument();
    expect(within(unowned[1]).getByText('5')).toBeInTheDocument();
    expect(screen.queryByText('Robin m1')).not.toBeInTheDocument();
    expect(screen.queryByText('6')).not.toBeInTheDocument();
  });

  it("offers only the nodes of the row's own queue to take it", async () => {
    nodes.mockResolvedValue({ data: twoClusters });
    adopt.mockResolvedValue({ data: { ...adoptResult(5).data, unowned: true, fromNode: null, dryRun: true } });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    const queueB = (await screen.findByText('bbbbbbbb')).closest('div') as HTMLElement;
    fireEvent.click(within(queueB).getByRole('button', { name: 'Adopt' }));

    await screen.findByText('Robin b1 would take 5 rows that no node owns.');
    const options = within(screen.getByLabelText('Receiving node')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Robin b1 (mta-b1)']);
    expect(adopt).toHaveBeenCalledWith('b1', { unowned: true }, true);
  });

  it('names no queue when only one has nodes, and puts a report without a queue ID with its service', async () => {
    nodes.mockResolvedValue({
      data: {
        services: [service('east', 'mta-1', true, QUEUE_A), service('west', 'mta-2', true, QUEUE_A), service('solo', null, true, QUEUE_M)],
        // Robin Admin read east's rows before east reported its queue ID.
        owners: [report('east', null, { 'mta-1': { ready: 2, claimed: 0, dead: 0 }, none: { ready: 1, claimed: 0, dead: 0 } }),
          report('solo', QUEUE_M, { none: { ready: 9, claimed: 0, dead: 0 } })],
      },
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-1');
    expect(within(row('mta-1')).getByText('2')).toBeInTheDocument();
    expect(within(row('No owner')).getByText('1')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 3 })).not.toBeInTheDocument();
  });

  it('warns about a Robin without a node ID on a queue other nodes share, and only there', async () => {
    nodes.mockResolvedValue({ data: twoClusters });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-a1');
    expect(screen.getByText(/^Robin a0 has no queue node ID, though other nodes share its queue/))
      .toHaveTextContent('Set queue.nodeId on Robin a0 and restart it, then adopt the rows no node owns into it.');
    expect(screen.getByText(/^Robin b0 has no queue node ID/)).toBeInTheDocument();
    expect(screen.queryByText(/Robin m1 has no queue node ID/)).not.toBeInTheDocument();
  });

  it('does not warn about Robins that report no queue ID, as their queues cannot be told apart', async () => {
    nodes.mockResolvedValue({
      data: data([service('east', 'mta-1'), service('solo', null)], { 'mta-1': { ready: 2, claimed: 0, dead: 0 } }),
    });
    render(<QueueNodes refreshKey={1} onChanged={vi.fn()} />);

    await screen.findByText('mta-1');
    expect(within(row('No node ID')).getByText('Robin solo')).toBeInTheDocument();
    expect(screen.queryByText(/has no queue node ID/)).not.toBeInTheDocument();
  });
});
