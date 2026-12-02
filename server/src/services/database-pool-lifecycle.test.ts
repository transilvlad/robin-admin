import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../logger.js';

const state = vi.hoisted(() => ({
  services: new Map<string, { serviceId: string; serviceType: string; metricsUrl: string | null }>(),
  pools: [] as Array<{ kind: string; dsn: string; end: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> }>,
}));

vi.mock('../db/queries/fleet-services.js', () => ({
  getFleetServiceById: async (id: string) => state.services.get(id),
  getEnabledFleetServices: async () => [...state.services.values()],
}));
vi.mock('../db/queries/config-store.js', () => ({
  POSTGRES_CONFIG_STORE_TABLE: 'postgres_config_store', MARIADB_CONFIG_STORE_TABLE: 'mariadb_config_store',
  getConfigStorePayload: vi.fn(), upsertConfigStorePayload: vi.fn(), deleteConfigStoreEntry: vi.fn(),
}));
vi.mock('pg', () => ({ default: { Pool: class {
  query = vi.fn(async () => ({ rows: [] }));
  on = vi.fn();
  end = vi.fn(async () => undefined);
  constructor(options: { connectionString: string }) {
    state.pools.push({ kind: 'postgres', dsn: options.connectionString, end: this.end, query: this.query });
  }
} } }));
vi.mock('mysql2/promise', () => ({ default: {
  createPool: (options: { host: string }) => {
    const end = vi.fn(async () => undefined);
    const query = vi.fn(async () => [[], []]);
    state.pools.push({ kind: 'mariadb', dsn: options.host, end, query });
    return { query, end, pool: { on: vi.fn() } };
  },
} }));

import { getPostgresActivity, prunePostgresPools } from './postgres.js';
import { getMariadbProcesslist, getMariadbTransactions, pruneMariadbPools } from './mariadb.js';

const specifications = [
  { kind: 'postgres', first: 'postgresql://old/app', next: 'postgresql://new/app', env: 'POSTGRES_ADMIN_DSN', probe: getPostgresActivity, prune: prunePostgresPools },
  { kind: 'mariadb', first: 'mysql://old/app', next: 'mysql://new/app', env: 'MARIADB_ADMIN_DSN', probe: getMariadbProcesslist, prune: pruneMariadbPools },
];

beforeEach(async () => {
  await Promise.all([prunePostgresPools([]), pruneMariadbPools([])]);
  state.services.clear();
  state.pools.length = 0;
  vi.clearAllMocks();
});

it('retiring a MariaDB pool preserves cached flavor metadata for an active pool', async () => {
  const active = { serviceId: 'active', serviceType: 'mariadb', metricsUrl: 'mysql://active/app' };
  state.services.set('active', active);
  state.services.set('retired', { ...active, serviceId: 'retired', metricsUrl: 'mysql://retired/app' });
  await getMariadbTransactions('active');
  await getMariadbTransactions('retired');
  const pool = state.pools.find(item => item.dsn === 'active')!;
  const versionQueries = () => pool.query.mock.calls.filter(([statement]) => String(statement.sql).includes('VERSION()')).length;
  expect(versionQueries()).toBe(1);
  await pruneMariadbPools([active]);
  await getMariadbTransactions('active');
  expect(versionQueries()).toBe(1);
});

describe.each(specifications)('$kind admin pool lifecycle', spec => {
  const service = (id: string, metricsUrl: string | null) => {
    const row = { serviceId: id, serviceType: spec.kind, metricsUrl };
    state.services.set(id, row);
    return row;
  };
  const pools = () => state.pools.filter(pool => pool.kind === spec.kind);

  it('keeps a shared endpoint until its last enabled service is removed, then permits reconnection', async () => {
    const first = service('first', spec.first);
    const shared = service('shared', spec.first);
    await spec.probe('first');
    await spec.probe('shared');
    expect(pools()).toHaveLength(1);
    await spec.prune([first, shared]);
    await spec.prune([shared]);
    expect(pools()[0].end).not.toHaveBeenCalled();
    await spec.prune([]);
    await spec.prune([]);
    expect(pools()[0].end).toHaveBeenCalledOnce();
    await spec.probe('shared');
    expect(pools()).toHaveLength(2);
  });

  it('closes the old DSN while preserving the replacement pool', async () => {
    service('first', spec.first);
    await spec.probe('first');
    const replacement = service('first', spec.next);
    await spec.probe('first');
    await spec.prune([replacement]);
    expect(pools()[0].end).toHaveBeenCalledOnce();
    expect(pools()[1].end).not.toHaveBeenCalled();
  });

  it('tracks changes to the environment fallback without keeping a retired pool', async () => {
    const previous = process.env[spec.env];
    try {
      process.env[spec.env] = spec.first;
      const current = service('first', null);
      await spec.probe('first');
      await spec.prune([current]);
      expect(pools()[0].end).not.toHaveBeenCalled();
      process.env[spec.env] = spec.next;
      await spec.prune([current]);
      expect(pools()[0].end).toHaveBeenCalledOnce();
    } finally {
      if (previous === undefined) delete process.env[spec.env];
      else process.env[spec.env] = previous;
    }
  });

  it('evicts before draining so a re-enabled service gets a fresh pool', async () => {
    service('first', spec.first);
    await spec.probe('first');
    let finish!: () => void;
    pools()[0].end.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const draining = spec.prune([]);
    await spec.probe('first');
    expect(pools()).toHaveLength(2);
    finish();
    await draining;
  });

  it('continues closing other retired pools when one close fails', async () => {
    service('first', spec.first);
    service('second', spec.next);
    await spec.probe('first');
    await spec.probe('second');
    pools()[0].end.mockRejectedValue(new Error('close failed'));
    await expect(spec.prune([])).resolves.toBeUndefined();
    for (const pool of pools()) expect(pool.end).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('pool close failed'), { error: 'close failed' });
  });
});
