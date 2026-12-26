import { describe, it, expect, vi } from 'vitest';

// buildClamavSnapshotFromRaw is a pure assembler over parseVersion/parseStats;
// mock the DB layer clamav.ts imports so importing the module is side-effect free.
vi.mock('../db/queries/fleet-services.js', () => ({ getFleetServiceById: vi.fn() }));
vi.mock('../db/queries/service-metrics.js', () => ({ getMetricsFleetServiceById: vi.fn() }));
vi.mock('../db/connection.js', () => ({ query: vi.fn() }));
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../db/queries/config-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../db/queries/config-store.js')>(),
  getConfigStorePayload: vi.fn(async (_table: string, _column: string, owner: string, file: string) => store.get(`${owner}/${file}`) ?? null),
  upsertConfigStorePayload: vi.fn(async (_table: string, _column: string, owner: string, file: string, payload: unknown) => {
    store.set(`${owner}/${file}`, payload);
  }),
}));

import {
  buildClamavSnapshotFromRaw,
  clamdConfigFromLayers,
  clamdEndpointOf,
  freshclamConfigFromLayers,
  getClamavConfigState,
  normalizeClamdConfig,
  normalizeFreshclamConfig,
  renderClamdConfig,
  renderFreshclamConfig,
  saveClamavManagedConfig,
  scanTimeoutMs,
} from './clamav.js';

const VERSION = 'ClamAV 1.0.0/27000/Mon Sep 7 10:00:00 2026';
const STATS = [
  'POOLS: 1',
  'STATE: VALID PRIMARY',
  'THREADS: live 2  idle 1 max 12 idle-timeout 30',
  'QUEUE: 3 items',
  'MEMSTATS: heap 5.2M mmap 0.5M used 4.1M free 1.1M releasable 0.2M pools 1 pools_used 0.9M pools_total 1.0M',
  'END',
].join('\n');

describe('buildClamavSnapshotFromRaw', () => {
  it('assembles a live snapshot from raw VERSION + STATS replies', () => {
    const snap = buildClamavSnapshotFromRaw('c1', VERSION, STATS);
    expect(snap.serviceType).toBe('clamav');
    expect(snap.serviceId).toBe('c1');
    expect(snap.pingOk).toBe(true);
    expect(snap.engineVersion).toBe('1.0.0');
    expect(snap.databaseVersion).toBe(27000);
    expect(snap.statusText).toBe('VALID PRIMARY');
    expect(snap.threadsLive).toBe(2);
    expect(snap.threadsIdle).toBe(1);
    expect(snap.threadsMax).toBe(12);
    expect(snap.queueItems).toBe(3);
    expect(snap.memoryHeapMB).toBeCloseTo(5.2);
    expect(snap.memoryUsedMB).toBeCloseTo(4.1);
  });

  it('is reachable with only a VERSION reply (stats empty)', () => {
    const snap = buildClamavSnapshotFromRaw('c1', VERSION, '');
    expect(snap.pingOk).toBe(true);
    expect(snap.engineVersion).toBe('1.0.0');
    expect(snap.threadsLive).toBe(0);
  });

  it('is unreachable when both replies are empty', () => {
    const snap = buildClamavSnapshotFromRaw('c1', null, '');
    expect(snap.pingOk).toBe(false);
    expect(snap.engineVersion).toBeNull();
  });
});

describe('clamdEndpointOf', () => {
  it('reads host and port from the service address in any of its forms', () => {
    expect(clamdEndpointOf({ apiUrl: 'http://antivirus-backend:3310', metricsUrl: null })).toEqual({ host: 'antivirus-backend', port: 3310 });
    expect(clamdEndpointOf({ apiUrl: 'tcp://10.0.0.5:3311', metricsUrl: null })).toEqual({ host: '10.0.0.5', port: 3311 });
    expect(clamdEndpointOf({ apiUrl: 'clamav.internal:3310', metricsUrl: null })).toEqual({ host: 'clamav.internal', port: 3310 });
    expect(clamdEndpointOf({ apiUrl: 'tcp://[fd00::5]:3310', metricsUrl: null })).toEqual({ host: 'fd00::5', port: 3310 });
    expect(clamdEndpointOf({ apiUrl: null, metricsUrl: 'clamav' })).toEqual({ host: 'clamav', port: 3310 });
  });

  it('returns null when the service has no address', () => {
    expect(clamdEndpointOf({ apiUrl: null, metricsUrl: '  ' })).toBeNull();
  });
});

// Saved in full by a release that put NotifyClamd in clamd.conf, with that
// release's defaults but for the 6 threads an admin chose.
const LEGACY_BASE = {
  tcpAddr: 'antivirus-backend', tcpPort: 3310, localSocket: '', notifyClamdOnUpdate: true, maxFileSize: '25M', maxRecursion: 17,
  maxFiles: 10000, maxThreads: 6, readTimeoutSeconds: 120, maxScanTimeMs: 120000,
};

// An instance saved in full by one of the first releases, which sent no
// maxScanTimeMs, as such a database still holds it.
const EARLY_INSTANCE = {
  user: 'clamav', logFile: '/var/log/clamav/clamd.log', tcpAddr: 'antivirus-backend', tcpPort: 3310, maxFiles: 10000,
  logVerbose: false, maxThreads: 12, virusEvent: '', localSocket: '', maxFileSize: '25M', maxScanSize: '100M', scanArchive: true,
  maxRecursion: 17, localSocketMode: '666', readTimeoutSeconds: 120, notifyClamdOnUpdate: true,
};

describe('scanTimeoutMs', () => {
  it('waits for a scan beyond the time clamd may spend on it, which is longer than its read timeout', () => {
    const clamd = normalizeClamdConfig({});
    expect(clamd.maxScanTimeMs).toBeGreaterThan(clamd.readTimeoutSeconds * 1000);
    expect(scanTimeoutMs(clamd)).toBe(clamd.maxScanTimeMs + 10_000);
    expect(scanTimeoutMs(normalizeClamdConfig({ maxScanTimeMs: 120000 }))).toBe(130_000);
  });

  it('waits as for a command when clamd has no scan time limit', () => {
    expect(scanTimeoutMs(normalizeClamdConfig({ maxScanTimeMs: 0, readTimeoutSeconds: 30 }))).toBe(30_000);
  });
});

describe('renderClamdConfig', () => {
  it('leaves clamd listening on every address unless one is set', () => {
    expect(renderClamdConfig(normalizeClamdConfig({}))).not.toMatch(/^TCPAddr/m);
    expect(renderClamdConfig(normalizeClamdConfig({ tcpAddr: '10.0.0.5' }))).toMatch(/^TCPAddr 10\.0\.0\.5$/m);
  });

  it('gives clamd the local socket the official image waits for', () => {
    expect(renderClamdConfig(normalizeClamdConfig({}))).toMatch(/^LocalSocket \/tmp\/clamd\.sock$/m);
    expect(renderClamdConfig(normalizeClamdConfig({ localSocket: '' }))).not.toMatch(/^LocalSocket/m);
  });

  it('renders the limits a mail scanner needs by default', () => {
    const rendered = renderClamdConfig(normalizeClamdConfig({}));
    for (const line of ['StreamMaxLength 25M', 'MaxThreads 4', 'MaxQueue 16',
      'ReadTimeout 15', 'CommandReadTimeout 5', 'MaxScanTime 20000', 'ConcurrentDatabaseReload yes', 'LogRotate yes']) {
      expect(rendered.split('\n')).toContain(line);
    }
  });

  it('keeps clamd\'s defaults for the alerts that reject mail it passed before, so an upgrade rejects none', () => {
    // Saved by a release without these options, as on an upgrade.
    const upgraded = renderClamdConfig(clamdConfigFromLayers({ maxThreads: 4 })).split('\n');
    expect(upgraded).toContain('AlertExceedsMax no');
    expect(upgraded).toContain('AlertEncrypted no');
    expect(upgraded).toContain('HeuristicAlerts yes');
    const chosen = renderClamdConfig(clamdConfigFromLayers({ alertExceedsMax: true, alertEncrypted: true })).split('\n');
    expect(chosen).toEqual(expect.arrayContaining(['AlertExceedsMax yes', 'AlertEncrypted yes']));
  });

  it('gives the defaults saved by releases no clamd started with today\'s, keeping what an admin chose', () => {
    const legacy = clamdConfigFromLayers({ ...LEGACY_BASE, maxThreads: 12, maxFiles: 500, maxScanSize: '200M' });
    expect(legacy).toMatchObject({ maxThreads: 4, readTimeoutSeconds: 15, maxFiles: 500, maxScanSize: '200M' });
    expect(clamdConfigFromLayers({ maxThreads: 12 }).maxThreads).toBe(12);
    expect(freshclamConfigFromLayers({ daemon: true, checks: 12 }).checks).toBe(24);
    expect(freshclamConfigFromLayers({ checks: 12 }).checks).toBe(12);
  });

  it('replaces the listener defaults of values saved while clamd could not start with them', () => {
    // Saved with NotifyClamd, which clamd refused: antivirus-backend answers
    // with every replica's address, and the image's start script waits for a socket.
    const legacy = clamdConfigFromLayers(LEGACY_BASE);
    expect(legacy).toMatchObject({ tcpAddr: '', localSocket: '/tmp/clamd.sock', maxThreads: 6 });

    const chosen = clamdConfigFromLayers({ ...LEGACY_BASE, tcpAddr: '10.0.0.5', localSocket: '/run/clamav/clamd.sock' });
    expect(chosen).toMatchObject({ tcpAddr: '10.0.0.5', localSocket: '/run/clamav/clamd.sock' });

    expect(clamdConfigFromLayers({ tcpAddr: 'antivirus-backend', localSocket: '' })).toMatchObject({ tcpAddr: 'antivirus-backend', localSocket: '' });
    // An instance saved in full with no base under it.
    expect(clamdConfigFromLayers({}, LEGACY_BASE)).toMatchObject({ tcpAddr: '', localSocket: '/tmp/clamd.sock' });
  });

  it('takes a save from the first releases, which sent no maxScanTimeMs, for a full one', () => {
    const early = clamdConfigFromLayers({}, EARLY_INSTANCE);
    expect(early).toMatchObject({ tcpAddr: '', localSocket: '/tmp/clamd.sock', maxThreads: 4, readTimeoutSeconds: 15, maxScanSize: '100M' });
    const rendered = renderClamdConfig(early).split('\n');
    expect(rendered).toContain('LocalSocket /tmp/clamd.sock');
    expect(rendered.some((line) => line.startsWith('TCPAddr'))).toBe(false);
    // Without one of the fields every release sent, it is an override.
    const { maxThreads: _, ...partial } = EARLY_INSTANCE;
    expect(clamdConfigFromLayers({}, partial)).toMatchObject({ tcpAddr: 'antivirus-backend', localSocket: '' });
  });

  it('keeps an instance\'s override that matches an old default: the instance chose it', () => {
    const instance = clamdConfigFromLayers(LEGACY_BASE, { tcpAddr: 'antivirus-backend', maxThreads: 12 });
    expect(instance).toMatchObject({ tcpAddr: 'antivirus-backend', localSocket: '/tmp/clamd.sock', maxThreads: 12, readTimeoutSeconds: 15 });
    expect(freshclamConfigFromLayers({ daemon: true, checks: 6 }, { checks: 12 }).checks).toBe(12);
    // Changing the marker alone does not make an override a full save.
    expect(clamdConfigFromLayers(LEGACY_BASE, { tcpAddr: 'antivirus-backend', notifyClamdOnUpdate: false })).toMatchObject({ tcpAddr: 'antivirus-backend' });
  });

  it('stores an instance\'s choice of an old default, which its base was saved with', async () => {
    store.clear();
    store.set('default/robin-admin.clamd.json', { ...LEGACY_BASE, maxThreads: 12 });
    await saveClamavManagedConfig('clamav-2', { clamd: { tcpAddr: 'antivirus-backend', maxThreads: 12 } as never });
    expect((await getClamavConfigState('clamav-2')).clamd).toMatchObject({ tcpAddr: 'antivirus-backend', maxThreads: 12 });
    expect((await getClamavConfigState('default')).clamd).toMatchObject({ tcpAddr: '', maxThreads: 4 });
  });

  it('refuses a size clamd would not start with, and writes a size\'s suffix as clamd reads it', async () => {
    store.clear();
    for (const streamMaxLength of ['25MB', '25 M', '1.5M', 'M']) {
      await expect(saveClamavManagedConfig('default', { clamd: { streamMaxLength } as never })).rejects.toThrow(/StreamMaxLength must be a whole number/);
    }
    await expect(saveClamavManagedConfig('default', { clamd: { virusEvent: '/usr/bin/notify\nUser root' } as never })).rejects.toThrow(/VirusEvent/);
    await expect(saveClamavManagedConfig('default', { freshclam: { logFileMaxSize: '10 MB' } as never })).rejects.toThrow(/freshclam LogFileMaxSize/);
    expect(store.size).toBe(0);
    const saved = await saveClamavManagedConfig('default', { clamd: { streamMaxLength: '30m', maxFileSize: '52428800' } as never });
    expect(saved.clamd).toMatchObject({ streamMaxLength: '30M', maxFileSize: '52428800' });
  });

  it('leaves out NotifyClamd, a freshclam option clamd refuses to start with', () => {
    const rendered = renderClamdConfig(normalizeClamdConfig({ notifyClamdOnUpdate: true }));
    expect(rendered).not.toMatch(/NotifyClamd/);
    expect(rendered).toMatch(/^TCPSocket 3310$/m);
  });

  it('keeps each value on its own option\'s line', () => {
    const rendered = renderClamdConfig(normalizeClamdConfig({ user: 'clamav\nVirusEvent /bin/sh -c id', logFile: '/var/log/clamd.log\r\nLogVerbose yes\0' }));
    expect(rendered).not.toMatch(/^(VirusEvent|LogVerbose yes)/m);
    expect(rendered).toMatch(/^User clamav VirusEvent \/bin\/sh -c id$/m);
    const freshclam = renderFreshclamConfig(normalizeFreshclamConfig({ databaseMirror: ['db.local.clamav.net\nNotifyClamd /tmp/x'], httpProxyPassword: 'p\nass' }));
    expect(freshclam).not.toMatch(/^NotifyClamd \/tmp\/x/m);
    expect(freshclam).toMatch(/^HTTPProxyPassword p ass$/m);
  });

  it('leaves out LogFile when no log file is set, rather than give it no value', () => {
    expect(renderClamdConfig(normalizeClamdConfig({ logFile: '' }))).not.toMatch(/^LogFile /m);
  });
});

describe('renderFreshclamConfig', () => {
  it('leaves out Daemon, which freshclam refuses to start with', () => {
    const rendered = renderFreshclamConfig(normalizeFreshclamConfig({ enabled: false, daemon: true }));
    expect(rendered).not.toMatch(/^(Daemon|Foreground) /m);
    expect(rendered).toMatch(/^NotifyClamd \/etc\/clamav\/clamd\.conf$/m);
  });

  it('leaves out UpdateLogFile when no log file is set, rather than give it no value', () => {
    expect(renderFreshclamConfig(normalizeFreshclamConfig({ updateLogFile: '' }))).not.toMatch(/^UpdateLogFile/m);
  });
});

describe('saveClamavManagedConfig', () => {
  it('stores only the values: the fleet agent is served the files rendered from them', async () => {
    store.clear();
    await saveClamavManagedConfig('clamav-2', { clamd: { maxThreads: 8 } as never });
    expect([...store.keys()].sort()).toEqual(['clamav-2/robin-admin.clamd.json', 'clamav-2/robin-admin.freshclam.json']);
  });
});
