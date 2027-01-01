import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { FleetService } from '../db/queries/fleet-services.js';
import * as fleetServices from '../db/queries/fleet-services.js';
import * as fleetAgentQueries from '../db/queries/fleet-agent-sync.js';
import * as fleetAgentSync from './fleet-agent-sync.js';
import * as rspamdQueries from '../db/queries/rspamd.js';
import { dkimKeyReaderUsedRecently } from '../db/queries/security.js';

vi.mock('../db/queries/fleet-services.js', () => ({
  getEnabledFleetServices: vi.fn(),
  getFleetServiceById: vi.fn(),
  getFleetServiceSoftwareVersion: vi.fn(),
}));

vi.mock('../db/queries/rspamd.js', () => ({
  listActiveDkimSigningKeys: vi.fn(),
  listDeliveredDkimSigningKeys: vi.fn(),
}));

vi.mock('../db/queries/security.js', () => ({ DKIM_KEY_READER_EVIDENCE_DAYS: 7, dkimKeyReaderUsedRecently: vi.fn() }));

vi.mock('../db/queries/secret-crypto.js', () => ({
  decryptStoredSecret: vi.fn((sealed: string) => {
    if (!sealed.startsWith('sealed:')) throw new Error('bad key');
    return sealed.slice('sealed:'.length);
  }),
}));

vi.mock('../db/queries/fleet-agent-sync.js', () => ({
  getFleetServiceSyncStatus: vi.fn(),
  listRobinConfigStoreEntriesForService: vi.fn(),
  listRspamdConfigStoreEntriesForService: vi.fn(),
  listDovecotConfigStoreEntriesForService: vi.fn(),
  listClamavConfigStoreEntriesForService: vi.fn(),
}));

const mockGetFleetServiceById = vi.mocked(fleetServices.getFleetServiceById);
const mockGetFleetServiceSyncStatus = vi.mocked(fleetAgentQueries.getFleetServiceSyncStatus);
const mockListRobinConfigStoreEntriesForService = vi.mocked(fleetAgentQueries.listRobinConfigStoreEntriesForService);
const mockListRspamdConfigStoreEntriesForService = vi.mocked(fleetAgentQueries.listRspamdConfigStoreEntriesForService);
const mockListDovecotConfigStoreEntriesForService = vi.mocked(fleetAgentQueries.listDovecotConfigStoreEntriesForService);
const mockListClamavConfigStoreEntriesForService = vi.mocked(fleetAgentQueries.listClamavConfigStoreEntriesForService);
const mockGetFleetServiceSoftwareVersion = vi.mocked(fleetServices.getFleetServiceSoftwareVersion);
const mockListActiveDkimSigningKeys = vi.mocked(rspamdQueries.listActiveDkimSigningKeys);
const mockListDeliveredDkimSigningKeys = vi.mocked(rspamdQueries.listDeliveredDkimSigningKeys);
const mockGetEnabledFleetServices = vi.mocked(fleetServices.getEnabledFleetServices);

function buildService(overrides: Partial<FleetService> = {}): FleetService {
  return {
    id: 1,
    serviceId: 'service-1',
    serviceType: 'robin',
    name: 'Service 1',
    description: null,
    apiUrl: 'https://service.test',
    healthUrl: null,
    metricsUrl: null,
    controllerUrl: null,
    normalUrl: null,
    enabled: true,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  mockGetFleetServiceById.mockReset();
  mockGetFleetServiceSyncStatus.mockReset();
  mockListRobinConfigStoreEntriesForService.mockReset();
  mockListRspamdConfigStoreEntriesForService.mockReset();
  mockGetFleetServiceSyncStatus.mockResolvedValue(null);
  mockGetFleetServiceSoftwareVersion.mockReset();
  mockListActiveDkimSigningKeys.mockReset();
  mockListActiveDkimSigningKeys.mockResolvedValue([]);
  mockListDeliveredDkimSigningKeys.mockReset();
  mockListDeliveredDkimSigningKeys.mockResolvedValue([]);
  mockGetEnabledFleetServices.mockReset();
  mockGetEnabledFleetServices.mockResolvedValue([]);
  vi.mocked(dkimKeyReaderUsedRecently).mockReset().mockResolvedValue(false);
});

function robinConfig(serviceId: string, dkimSigning: Record<string, unknown>) {
  return [{
    ownerId: serviceId,
    fileName: 'rspamd.json5',
    payloadJson: { enabled: true, dkimSigning },
    updatedEpoch: 100,
    sha256: 'f'.repeat(64),
  }];
}

const created = new Date('2026-12-01T00:00:00Z');
const deliveredKeys = [
  { domain: 'example.test', signDomain: 'example.test', selector: '20261201', state: 'active' as const, privateKeyEnc: 'sealed:ACTIVE-PEM', createdAt: created },
  { domain: 'example.test', signDomain: 'example.test', selector: '20261218', state: 'staged' as const, privateKeyEnc: 'sealed:STAGED-PEM', createdAt: created },
  { domain: 'example.test', signDomain: 'example.test', selector: '20261101', state: 'retired' as const, privateKeyEnc: 'sealed:RETIRED-PEM', createdAt: created },
  { domain: 'Sub.Example.test', signDomain: 'Example.test', selector: 'sub1', state: 'active' as const, privateKeyEnc: 'sealed:SUB-PEM', createdAt: created },
];

describe('Robin DKIM key delivery', () => {
  it('ships each key Robin may sign with under dkim/, named for its d= domain', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'robin-1', serviceType: 'robin' }));
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true, backend: 'native' }));
    mockListDeliveredDkimSigningKeys.mockResolvedValue(deliveredKeys);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-1');
    expect(manifest?.files.map((file) => file.fileName)).toEqual([
      'rspamd.json5',
      'dkim/example.test.20261201.key',
      'dkim/example.test.sub1.key',
      'dkim/example.test.20261218.key',
      'dkim/example.test.20261101.key',
    ]);
    const staged = await fleetAgentSync.getManagedServiceConfigFile('robin-1', 'dkim/example.test.20261218.key');
    expect(staged).toEqual(expect.objectContaining({ payloadKind: 'text', payload: 'STAGED-PEM', source: 'service' }));
    // The same keys give the same manifest, so an applied manifest stays applied.
    expect((await fleetAgentSync.buildManagedServiceManifest('robin-1'))?.sha256).toBe(manifest?.sha256);
  });

  it('ships no keys to a Robin that does not sign', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'robin-1', serviceType: 'robin' }));
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: false }));
    mockListDeliveredDkimSigningKeys.mockResolvedValue(deliveredKeys);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-1');
    expect(manifest?.files.map((file) => file.fileName)).toEqual(['rspamd.json5']);
    expect(mockListDeliveredDkimSigningKeys).not.toHaveBeenCalled();
  });

  it('leaves out a key whose names would leave the key directory, or that cannot be decrypted', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'robin-1', serviceType: 'robin' }));
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true }));
    mockListDeliveredDkimSigningKeys.mockResolvedValue([
      { ...deliveredKeys[0], signDomain: '../etc', selector: 'x' },
      { ...deliveredKeys[1], privateKeyEnc: 'unreadable' },
      deliveredKeys[2],
    ]);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-1');
    expect(manifest?.files.map((file) => file.fileName)).toEqual(['rspamd.json5', 'dkim/example.test.20261101.key']);
  });

  it('gives an rspamd service no Robin key files', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'rspamd-core', serviceType: 'rspamd' }));
    mockListRspamdConfigStoreEntriesForService.mockResolvedValue([]);
    mockListDeliveredDkimSigningKeys.mockResolvedValue(deliveredKeys);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-core');
    expect(manifest?.files).toEqual([]);
  });
});

describe('Robin DKIM key delivery check', () => {
  const agentRobin = buildService({ serviceId: 'robin-1', name: 'Robin 1', serviceType: 'robin', configAgentId: 'agent-1' } as Partial<FleetService>);

  function syncStatus(overrides: Record<string, unknown>) {
    return { lastApplyStatus: 'succeeded', lastAppliedSha256: null, metadataJson: {}, syncRequestedAt: null, ...overrides } as never;
  }

  // The enabled services of the type asked for, as the query returns them.
  function enabledServices(services: FleetService[]) {
    mockGetEnabledFleetServices.mockImplementation(async (type) => services.filter((service) => !type || service.serviceType === type));
    mockGetFleetServiceById.mockImplementation(async (serviceId) => services.find((service) => service.serviceId === serviceId) ?? null);
  }

  it('counts a key delivered at once when no Robin gets keys from an agent', async () => {
    enabledServices([buildService({ serviceId: 'robin-direct', serviceType: 'robin' })]);
    mockListRobinConfigStoreEntriesForService.mockResolvedValue([]);
    vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);

    await expect(fleetAgentSync.checkRobinDkimKeyDelivery({ domain: 'example.test', signDomain: 'example.test', selector: '20261218' }))
      .resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
  });

  it('waits, and says what to do, when nothing is known to sign', async () => {
    const key = { domain: 'example.test', signDomain: 'example.test', selector: '20261218' };
    mockListRobinConfigStoreEntriesForService.mockResolvedValue([]);
    for (const services of [[], [buildService({ serviceId: 'robin-direct', serviceType: 'robin' })]]) {
      enabledServices(services);
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({
        mode: 'direct', delivered: false, pending: [expect.stringContaining('none is known')], reason: expect.stringContaining('dkim:read-key'),
      });
    }
  });

  it('waits until the agent applied the manifest holding the key', async () => {
    enabledServices([agentRobin]);
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true }));
    mockListDeliveredDkimSigningKeys.mockResolvedValue(deliveredKeys.slice(0, 2));
    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-1');

    mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: 'older' }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery({ domain: 'example.test', signDomain: 'example.test', selector: '20261218' }))
      .resolves.toEqual({ mode: 'agent', delivered: false, pending: ['Robin 1'] });

    mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: manifest?.sha256 }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery({ domain: 'example.test', signDomain: 'example.test', selector: '20261218' }))
      .resolves.toEqual({ mode: 'agent', delivered: true, pending: [] });

    // A key the manifest does not hold is not delivered, whatever was applied.
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery({ domain: 'example.test', signDomain: 'example.test', selector: 'other' }))
      .resolves.toMatchObject({ delivered: false });
  });

  it('does not count a key delivered to a Robin that signs with key files no agent places', async () => {
    enabledServices([buildService({ serviceId: 'robin-1', name: 'Robin 1', serviceType: 'robin' })]);
    const key = { domain: 'example.test', signDomain: 'example.test', selector: '20261218' };
    // Robin's own default is "file". Another Robin reading its keys here does not help this one.
    vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
    for (const signing of [{ enabled: true }, { enabled: true, keySource: 'file' }]) {
      mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', signing));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({
        mode: 'agent', delivered: false, pending: ['Robin 1'], reason: expect.stringContaining('no config agent'),
      });
    }
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true, keySource: 'robin-admin' }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
  });

  it('does not count a failed apply, or files only staged by an apply-only agent', async () => {
    enabledServices([agentRobin]);
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true }));
    mockListDeliveredDkimSigningKeys.mockResolvedValue(deliveredKeys.slice(0, 2));
    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-1');
    const key = { domain: 'example.test', signDomain: 'example.test', selector: '20261218' };

    mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastApplyStatus: 'failed', lastAppliedSha256: manifest?.sha256 }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({ delivered: false });

    mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({
      lastAppliedSha256: manifest?.sha256,
      metadataJson: { message: '2 file(s) staged under /usr/local/robin/cfg (reload skipped: apply-only)' },
    }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({ delivered: false });

    mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: manifest?.sha256, metadataJson: { stagedOnly: true } }));
    await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({ delivered: false });
  });

  it('treats an agent-managed Robin that does not sign as not needing the key', async () => {
    enabledServices([agentRobin]);
    vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
    mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: false }));

    await expect(fleetAgentSync.checkRobinDkimKeyDelivery({ domain: 'example.test', signDomain: 'example.test', selector: '20261218' }))
      .resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
  });

  describe('with Rspamd signing', () => {
    const key = { domain: 'Example.test', signDomain: 'example.test', selector: '20261218' };
    const agentRspamd = buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd', configAgentId: 'agent-1' } as Partial<FleetService>);
    const dkimConf = (enabled: boolean) => [{
      ownerId: 'default', fileName: 'dkim_signing.conf', payloadJson: { content: `enabled = ${enabled};\n` }, updatedEpoch: 200, sha256: 'c'.repeat(64),
    }];
    const staged = { ...deliveredKeys[1], domain: 'Example.test' };

    beforeEach(() => {
      mockListRobinConfigStoreEntriesForService.mockResolvedValue([]);
      mockListRspamdConfigStoreEntriesForService.mockResolvedValue(dkimConf(true));
      mockListDeliveredDkimSigningKeys.mockResolvedValue([staged]);
    });

    it('ships a staged key to Rspamd without naming it as a signing key', async () => {
      enabledServices([agentRspamd]);
      const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-1');
      expect(manifest?.files.map((file) => file.fileName)).toEqual(['dkim_signing.conf', 'dkim/Example.test.20261218.key']);
      expect((await fleetAgentSync.getManagedServiceConfigFile('rspamd-1', 'dkim_signing.conf'))?.payload).not.toContain('20261218');
    });

    it('waits until Rspamd has the key in place, not only staged', async () => {
      enabledServices([agentRspamd]);
      const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-1');
      const waiting = { mode: 'agent', delivered: false, pending: ['Rspamd 1'] };

      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual(waiting);
      mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: manifest?.sha256, metadataJson: { stagedOnly: true } }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual(waiting);
      mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: manifest?.sha256 }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'agent', delivered: true, pending: [] });
    });

    it('does not count a key delivered to an Rspamd no agent places files for', async () => {
      enabledServices([buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd' })]);
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({ delivered: false, pending: ['Rspamd 1'] });
    });

    // Such a key was promoted at once before Rspamd counted as a signer.
    it('says what to do about an Rspamd that signs but has no agent, also when a Robin reads its keys', async () => {
      enabledServices([buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd' })]);
      for (const robinReads of [false, true]) {
        vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(robinReads);
        const delivery = await fleetAgentSync.checkRobinDkimKeyDelivery(key);
        expect(delivery).toEqual({ mode: 'agent', delivered: false, pending: ['Rspamd 1'], reason: expect.stringContaining('no config agent') });
        expect(delivery.reason).toContain('turn its DKIM signing off');
      }
    });

    it('gives no reason for an Rspamd whose agent has only not applied the key yet', async () => {
      enabledServices([agentRspamd]);
      expect((await fleetAgentSync.checkRobinDkimKeyDelivery(key)).reason).toBeUndefined();
    });

    it('keeps the reason of a Robin without an agent when an Rspamd has none either', async () => {
      enabledServices([
        buildService({ serviceId: 'robin-1', name: 'Robin 1', serviceType: 'robin' }),
        buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd' }),
      ]);
      mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({
        mode: 'agent', delivered: false, pending: ['Robin 1', 'Rspamd 1'], reason: expect.stringContaining('A Robin signs with key files'),
      });
    });

    it('waits for an Rspamd whose signing is not managed only when no Robin is known to sign', async () => {
      const directRobin = buildService({ serviceId: 'robin-1', serviceType: 'robin' });
      enabledServices([directRobin, agentRspamd]);
      mockListRspamdConfigStoreEntriesForService.mockResolvedValue([]);
      mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: false }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({ delivered: false, pending: ['Rspamd 1'] });

      mockListRobinConfigStoreEntriesForService.mockResolvedValue(robinConfig('robin-1', { enabled: true, keySource: 'robin-admin' }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
    });

    it('counts a key delivered in the suite, where Robin reads it and Rspamd is registered but does not sign', async () => {
      enabledServices([
        buildService({ serviceId: 'robin-1', serviceType: 'robin' }),
        buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd' }),
      ]);
      mockListRspamdConfigStoreEntriesForService.mockResolvedValue([]);
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toMatchObject({
        delivered: false, pending: ['Rspamd 1'], reason: expect.stringContaining('dkim:read-key'),
      });
      vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
    });

    it('waits for an Rspamd that signs from delivered files, also when a Robin reads its keys', async () => {
      enabledServices([agentRspamd]);
      vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'agent', delivered: false, pending: ['Rspamd 1'] });
      const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-1');
      mockGetFleetServiceSyncStatus.mockResolvedValue(syncStatus({ lastAppliedSha256: manifest?.sha256 }));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'agent', delivered: true, pending: [] });
    });

    it('leaves out an Rspamd whose managed signing is off', async () => {
      enabledServices([agentRspamd]);
      vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
      mockListRspamdConfigStoreEntriesForService.mockResolvedValue(dkimConf(false));
      await expect(fleetAgentSync.checkRobinDkimKeyDelivery(key)).resolves.toEqual({ mode: 'direct', delivered: true, pending: [] });
    });

    it('reads off as Rspamd does in a file edited by hand, and nothing else as off', async () => {
      // Without an agent, so that an Rspamd taken to sign holds the key back.
      enabledServices([buildService({ serviceId: 'rspamd-1', name: 'Rspamd 1', serviceType: 'rspamd' })]);
      vi.mocked(dkimKeyReaderUsedRecently).mockResolvedValue(true);
      const conf = (content: string) => [{ ownerId: 'default', fileName: 'dkim_signing.conf', payloadJson: { content }, updatedEpoch: 200, sha256: 'c'.repeat(64) }];
      const delivered = async (content: string) => {
        mockListRspamdConfigStoreEntriesForService.mockResolvedValue(conf(content));
        return (await fleetAgentSync.checkRobinDkimKeyDelivery(key)).delivered;
      };
      for (const off of ['enabled = false;', 'enabled = no;', '# managed\n  enabled=off;\n', 'enabled = false']) {
        expect(await delivered(off), off).toBe(true);
      }
      for (const on of ['enabled = true;', 'enabled = yes;', 'enabled = "nothing";', '# enabled = false;', 'sign_local = false;', 'enabled = offline;']) {
        expect(await delivered(on), on).toBe(false);
      }
    });
  });
});

describe('fleet agent sync service', () => {
  it('builds merged robin manifests from default plus override rows', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({
      serviceId: 'robin-east',
      serviceType: 'robin',
    }));
    mockListRobinConfigStoreEntriesForService.mockResolvedValue([
      {
        ownerId: 'default',
        fileName: 'config.json5',
        payloadJson: {
          host: '0.0.0.0',
          nested: { enabled: true, port: 25 },
        },
        updatedEpoch: 100,
        sha256: 'a'.repeat(64),
      },
      {
        ownerId: 'robin-east',
        fileName: 'config.json5',
        payloadJson: {
          nested: { port: 2525 },
          tls: true,
        },
        updatedEpoch: 150,
        sha256: 'b'.repeat(64),
      },
    ]);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('robin-east');
    const file = await fleetAgentSync.getManagedServiceConfigFile('robin-east', 'config.json5');

    expect(manifest?.files).toEqual([
      expect.objectContaining({
        fileName: 'config.json5',
        payloadKind: 'json',
        source: 'merged',
      }),
    ]);
    expect(file).toEqual(expect.objectContaining({
      serviceId: 'robin-east',
      serviceType: 'robin',
      source: 'merged',
      payload: {
        host: '0.0.0.0',
        nested: { enabled: true, port: 2525 },
        tls: true,
      },
    }));
  });

  it('exposes rspamd managed text files with content hashes', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({
      serviceId: 'rspamd-core',
      serviceType: 'rspamd',
    }));
    mockListRspamdConfigStoreEntriesForService.mockResolvedValue([
      {
        ownerId: 'rspamd-core',
        fileName: 'dkim_signing.conf',
        payloadJson: {
          content: '# Managed by Robin Admin\nenabled = true;\n',
          managedBy: 'Robin Admin',
        },
        updatedEpoch: 200,
        sha256: 'c'.repeat(64),
      },
    ]);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-core');
    const file = await fleetAgentSync.getManagedServiceConfigFile('rspamd-core', 'dkim_signing.conf');

    expect(manifest?.files).toEqual([
      expect.objectContaining({
        fileName: 'dkim_signing.conf',
        payloadKind: 'text',
        source: 'override',
      }),
    ]);
    expect(file).toEqual(expect.objectContaining({
      payloadKind: 'text',
      payload: '# Managed by Robin Admin\nenabled = true;\n',
    }));
    expect(file?.etag).toBe(`"${file?.sha256}"`);
  });

  it('delivers active DKIM keys with the selector map in dkim_signing.conf', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'rspamd-core', serviceType: 'rspamd' }));
    mockListRspamdConfigStoreEntriesForService.mockResolvedValue([{
      ownerId: 'default',
      fileName: 'dkim_signing.conf',
      payloadJson: { content: '# Managed by Robin Admin\nenabled = true;\n' },
      updatedEpoch: 200,
      sha256: 'c'.repeat(64),
    }]);
    mockListActiveDkimSigningKeys.mockResolvedValue([
      { domain: 'example.test', selector: 's2', privateKeyEnc: 'sealed:PEM-EXAMPLE' },
      { domain: 'broken.test', selector: 's1', privateKeyEnc: 'unreadable' },
    ]);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('rspamd-core');
    const conf = await fleetAgentSync.getManagedServiceConfigFile('rspamd-core', 'dkim_signing.conf');
    const key = await fleetAgentSync.getManagedServiceConfigFile('rspamd-core', 'dkim/example.test.s2.key');

    // A key that can't be decrypted is left out rather than failing the manifest.
    expect(manifest?.files.map((file) => file.fileName)).toEqual(['dkim_signing.conf', 'dkim/example.test.s2.key']);
    expect(conf?.payload).toContain('  "example.test" {\n    path = "$LOCAL_CONFDIR/local.d/dkim/example.test.s2.key";\n    selector = "s2";');
    expect(conf?.payload).not.toContain('broken.test');
    expect(key?.payload).toBe('PEM-EXAMPLE');
  });

  it('matches weak and strong etags', () => {
    expect(fleetAgentSync.etagMatches('W/"abc", "def"', '"def"')).toBe(true);
    expect(fleetAgentSync.etagMatches('"abc"', '"def"')).toBe(false);
  });

  it('serves the Dovecot include rendered for the version the agent reported', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'mail', serviceType: 'dovecot' }));
    mockListDovecotConfigStoreEntriesForService.mockResolvedValue([
      {
        ownerId: 'mail',
        fileName: 'managed.json',
        payloadJson: { dovecotVersion: '2.3', disablePlaintextAuth: true },
        updatedEpoch: 300,
        sha256: 'd'.repeat(64),
      },
      {
        ownerId: 'mail',
        fileName: '50-robin-managed.conf',
        payloadJson: { content: '# Managed by Robin Admin\ndisable_plaintext_auth = yes\n', managedBy: 'robin-admin' },
        updatedEpoch: 300,
        sha256: 'e'.repeat(64),
      },
    ]);

    mockGetFleetServiceSoftwareVersion.mockResolvedValue(null);
    const unknown = await fleetAgentSync.getManagedServiceConfigFile('mail', '50-robin-managed.conf');
    expect(unknown?.payload).toContain('disable_plaintext_auth = yes');

    mockGetFleetServiceSoftwareVersion.mockResolvedValue('2.4.2');
    const file = await fleetAgentSync.getManagedServiceConfigFile('mail', '50-robin-managed.conf');
    expect(file?.payload).toContain('auth_allow_cleartext = no');
    expect(file?.payload).not.toContain('disable_plaintext_auth');
    expect(file?.sha256).not.toBe(unknown?.sha256);
    expect(file?.etag).toBe(`"${file?.sha256}"`);
  });

  it('serves clamd.conf and freshclam.conf rendered from their values, not as an older release saved them', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'suite-clamav', serviceType: 'clamav' }));
    mockListClamavConfigStoreEntriesForService.mockResolvedValue([
      {
        ownerId: 'default',
        fileName: 'robin-admin.clamd.json',
        payloadJson: {
          tcpAddr: 'antivirus-backend', tcpPort: 3310, localSocket: '', notifyClamdOnUpdate: true, maxFileSize: '25M',
          maxRecursion: 17, maxFiles: 10000, maxThreads: 12, readTimeoutSeconds: 120, maxScanTimeMs: 120000,
        },
        updatedEpoch: 300,
        sha256: 'a'.repeat(64),
      },
      {
        ownerId: 'default',
        fileName: 'clamd.conf',
        payloadJson: { content: 'TCPAddr antivirus-backend\nTCPSocket 3310\nMaxThreads 12\nNotifyClamd yes', managedBy: 'robin-admin' },
        updatedEpoch: 300,
        sha256: 'b'.repeat(64),
      },
      {
        ownerId: 'default',
        fileName: 'robin-admin.freshclam.json',
        payloadJson: { checks: 12, daemon: true },
        updatedEpoch: 300,
        sha256: 'c'.repeat(64),
      },
      {
        ownerId: 'default',
        fileName: 'freshclam.conf',
        payloadJson: { content: 'Checks 12\nDaemon yes', managedBy: 'robin-admin' },
        updatedEpoch: 300,
        sha256: 'd'.repeat(64),
      },
    ]);

    const clamd = await fleetAgentSync.getManagedServiceConfigFile('suite-clamav', 'clamd.conf');
    expect(clamd?.payload).toMatch(/^TCPSocket 3310$/m);
    // 12 threads was the old default, saved with every config.
    expect(clamd?.payload).toMatch(/^MaxThreads 4$/m);
    expect(clamd?.payload).toMatch(/^LocalSocket \/tmp\/clamd\.sock$/m);
    expect(clamd?.payload).not.toMatch(/TCPAddr|NotifyClamd/);
    expect(clamd?.etag).toBe(`"${clamd?.sha256}"`);

    const freshclam = await fleetAgentSync.getManagedServiceConfigFile('suite-clamav', 'freshclam.conf');
    expect(freshclam?.payload).toMatch(/^Checks 24$/m);
    expect(freshclam?.payload).not.toMatch(/Daemon/);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('suite-clamav');
    expect(manifest?.files.find((file) => file.fileName === 'clamd.conf')?.sha256).toBe(clamd?.sha256);
  });

  it('serves clamd.conf and freshclam.conf from their values alone, as Robin Admin saves them', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'suite-clamav-2', serviceType: 'clamav' }));
    mockListClamavConfigStoreEntriesForService.mockResolvedValue([
      { ownerId: 'default', fileName: 'robin-admin.clamd.json', payloadJson: { maxThreads: 6 }, updatedEpoch: 300, sha256: 'a'.repeat(64) },
      { ownerId: 'suite-clamav-2', fileName: 'robin-admin.clamd.json', payloadJson: { maxThreads: 8 }, updatedEpoch: 400, sha256: 'b'.repeat(64) },
      { ownerId: 'default', fileName: 'robin-admin.freshclam.json', payloadJson: { checks: 6 }, updatedEpoch: 300, sha256: 'c'.repeat(64) },
    ]);

    const manifest = await fleetAgentSync.buildManagedServiceManifest('suite-clamav-2');
    expect(manifest?.files.map((file) => [file.fileName, file.source])).toEqual([
      ['clamd.conf', 'merged'],
      ['freshclam.conf', 'default'],
      ['robin-admin.clamd.json', 'merged'],
      ['robin-admin.freshclam.json', 'default'],
    ]);
    const clamd = await fleetAgentSync.getManagedServiceConfigFile('suite-clamav-2', 'clamd.conf');
    expect(clamd?.payload).toMatch(/^MaxThreads 8$/m);
    expect(clamd?.updatedAt).toBe(new Date(400 * 1000).toISOString());
    expect(clamd?.etag).toBe(`"${clamd?.sha256}"`);
    expect((await fleetAgentSync.getManagedServiceConfigFile('suite-clamav-2', 'freshclam.conf'))?.payload).toMatch(/^Checks 6$/m);
  });

  it('keeps an instance\'s ClamAV override that matches a default its base was saved with', async () => {
    mockGetFleetServiceById.mockResolvedValue(buildService({ serviceId: 'suite-clamav-2', serviceType: 'clamav' }));
    mockListClamavConfigStoreEntriesForService.mockResolvedValue([
      {
        ownerId: 'default',
        fileName: 'robin-admin.clamd.json',
        payloadJson: {
          tcpAddr: 'antivirus-backend', tcpPort: 3310, localSocket: '', notifyClamdOnUpdate: true, maxFileSize: '25M',
          maxRecursion: 17, maxFiles: 10000, maxThreads: 12, readTimeoutSeconds: 120, maxScanTimeMs: 120000,
        },
        updatedEpoch: 300,
        sha256: 'a'.repeat(64),
      },
      {
        ownerId: 'suite-clamav-2',
        fileName: 'robin-admin.clamd.json',
        payloadJson: { tcpAddr: 'antivirus-backend' },
        updatedEpoch: 400,
        sha256: 'b'.repeat(64),
      },
      {
        ownerId: 'suite-clamav-2',
        fileName: 'clamd.conf',
        payloadJson: { content: 'TCPAddr antivirus-backend\nTCPSocket 3310\nNotifyClamd yes', managedBy: 'robin-admin' },
        updatedEpoch: 400,
        sha256: 'c'.repeat(64),
      },
    ]);

    const clamd = await fleetAgentSync.getManagedServiceConfigFile('suite-clamav-2', 'clamd.conf');
    expect(clamd?.payload).toMatch(/^TCPAddr antivirus-backend$/m);
    expect(clamd?.payload).toMatch(/^LocalSocket \/tmp\/clamd\.sock$/m);
    expect(clamd?.payload).not.toMatch(/NotifyClamd/);
  });
});
