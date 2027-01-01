import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const {
  createFleetService,
  updateFleetService,
  getFleetServiceById,
  assignFleetServiceAgent,
  assignFleetServiceLogAgent,
  assignFleetServiceConfigAgent,
  getFleetAgentById,
  getRspamdSettings,
  updateRspamdSettings,
} = vi.hoisted(() => ({
  createFleetService: vi.fn(),
  updateFleetService: vi.fn(),
  getFleetServiceById: vi.fn(),
  assignFleetServiceAgent: vi.fn(),
  assignFleetServiceLogAgent: vi.fn(),
  assignFleetServiceConfigAgent: vi.fn(),
  getFleetAgentById: vi.fn(),
  getRspamdSettings: vi.fn(),
  updateRspamdSettings: vi.fn(),
}));

vi.mock('../db/queries/fleet-services.js', () => ({
  createFleetService,
  updateFleetService,
  getFleetServiceById,
  assignFleetServiceAgent,
  assignFleetServiceLogAgent,
  assignFleetServiceConfigAgent,
}));
vi.mock('../db/queries/fleet-agents.js', () => ({ getFleetAgentById }));
vi.mock('../db/queries/rspamd.js', () => ({ getRspamdSettings, updateRspamdSettings }));
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { bootstrapFleetServicesFromConfig } from './fleet-service-bootstrap.js';
import { logger } from '../logger.js';

describe('bootstrapFleetServicesFromConfig', () => {
  const ORIGINAL = process.env.FLEET_SERVICES_BOOTSTRAP_JSON;
  beforeEach(() => {
    vi.clearAllMocks();
    getFleetServiceById.mockResolvedValue(null); // service absent by default
    getFleetAgentById.mockResolvedValue({ agentId: 'x' }); // agent present by default
  });
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.FLEET_SERVICES_BOOTSTRAP_JSON;
    else process.env.FLEET_SERVICES_BOOTSTRAP_JSON = ORIGINAL;
  });

  it('does nothing when the env var is unset', async () => {
    delete process.env.FLEET_SERVICES_BOOTSTRAP_JSON;
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).not.toHaveBeenCalled();
  });

  it('registers a new fully-specified service and applies axis wiring', async () => {
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 'suite-dovecot', serviceType: 'dovecot', name: 'Suite Dovecot', agentId: 'dovecot-agent', logAgentId: null },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'suite-dovecot', serviceType: 'dovecot', name: 'Suite Dovecot' }));
    expect(assignFleetServiceAgent).toHaveBeenCalledWith('suite-dovecot', 'dovecot-agent');
    expect(assignFleetServiceLogAgent).toHaveBeenCalledWith('suite-dovecot', null);
  });

  it('upserts (updates, not re-creates) an existing service and still applies wiring', async () => {
    getFleetServiceById.mockResolvedValue({ serviceId: 'suite-clamav' });
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 'suite-clamav', serviceType: 'clamav', name: 'Suite ClamAV', apiUrl: 'http://antivirus-backend:3310', logAgentId: 'suite-log-agent' },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).not.toHaveBeenCalled();
    expect(updateFleetService).toHaveBeenCalledWith('suite-clamav', expect.objectContaining({ name: 'Suite ClamAV', apiUrl: 'http://antivirus-backend:3310' }));
    expect(assignFleetServiceLogAgent).toHaveBeenCalledWith('suite-clamav', 'suite-log-agent');
  });

  it('keeps a normal worker URL an operator set, and fills an empty one', async () => {
    const entry = { serviceId: 'rspamd', serviceType: 'rspamd', name: 'Suite Rspamd',
      controllerUrl: 'http://spam-backend:11334', normalUrl: 'http://spam-backend:11333' };
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([entry]);

    getFleetServiceById.mockResolvedValue({ serviceId: 'rspamd', normalUrl: 'http://rspamd.internal:11333', controllerUrl: 'http://old:11334' });
    await bootstrapFleetServicesFromConfig();
    const kept = updateFleetService.mock.calls[0][1];
    expect(kept.normalUrl).toBeUndefined();
    // The other URLs are the install's, and are set again as before.
    expect(kept).toMatchObject({ name: 'Suite Rspamd', controllerUrl: 'http://spam-backend:11334' });

    for (const empty of [null, '', undefined]) {
      updateFleetService.mockClear();
      getFleetServiceById.mockResolvedValue({ serviceId: 'rspamd', normalUrl: empty });
      await bootstrapFleetServicesFromConfig();
      expect(updateFleetService).toHaveBeenCalledWith('rspamd', expect.objectContaining({ normalUrl: 'http://spam-backend:11333' }));
    }

    // An entry that names none changes none.
    updateFleetService.mockClear();
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([{ ...entry, normalUrl: undefined }]);
    getFleetServiceById.mockResolvedValue({ serviceId: 'rspamd', normalUrl: null });
    await bootstrapFleetServicesFromConfig();
    expect(updateFleetService.mock.calls[0][1].normalUrl).toBeUndefined();
    expect(createFleetService).not.toHaveBeenCalled();
  });

  it('supports wiring-only entries (no serviceType/name)', async () => {
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 'rspamd', configAgentId: 'rspamd-agent' },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).not.toHaveBeenCalled();
    expect(assignFleetServiceConfigAgent).toHaveBeenCalledWith('rspamd', 'rspamd-agent');
  });

  it('skips axis wiring when the referenced agent is not provisioned (FK guard)', async () => {
    getFleetAgentById.mockResolvedValue(null); // agent missing
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 'suite-postfix', serviceType: 'postfix', name: 'Suite Postfix', agentId: 'postfix-agent' },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).toHaveBeenCalled();
    expect(assignFleetServiceAgent).not.toHaveBeenCalled();
  });

  it('clears an axis with null without consulting the agent table', async () => {
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 'suite-x', logAgentId: null },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(getFleetAgentById).not.toHaveBeenCalled();
    expect(assignFleetServiceLogAgent).toHaveBeenCalledWith('suite-x', null);
  });

  it('skips entries missing serviceId and unknown service types', async () => {
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceType: 'redis', name: 'no id' },
      { serviceId: 'bad', serviceType: 'not-a-type', name: 'x' },
      { serviceId: 'ok', serviceType: 'redis', name: 'Redis' },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).toHaveBeenCalledTimes(1);
    expect(createFleetService).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'ok' }));
  });

  it('ignores malformed JSON and non-array payloads without throwing', async () => {
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = '{not json';
    await expect(bootstrapFleetServicesFromConfig()).resolves.toBeUndefined();
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify({ serviceId: 'x' });
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).not.toHaveBeenCalled();
  });

  it('continues past a per-entry failure', async () => {
    createFleetService.mockRejectedValueOnce(new Error('db down'));
    process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([
      { serviceId: 's1', serviceType: 'redis', name: 'one' },
      { serviceId: 's2', serviceType: 'postgres', name: 'two' },
    ]);
    await bootstrapFleetServicesFromConfig();
    expect(createFleetService).toHaveBeenCalledTimes(2);
  });

  describe('an Rspamd service', () => {
    let dir: string;
    const entry = (extra: Record<string, unknown>) => JSON.stringify([{ serviceId: 'rspamd', serviceType: 'rspamd', name: 'Suite Rspamd',
      controllerUrl: 'http://spam-backend:11334', normalUrl: 'http://spam-backend:11333', ...extra }]);
    const stored = (over: Record<string, unknown> = {}) => ({ rspamdStoreDir: '', rspamdTrainingDir: '', rspamdConfigDir: '',
      rspamdControllerPassword: '', rspamdEnablePassword: '', ...over });

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'rspamd-bootstrap-'));
      await writeFile(join(dir, 'controller'), 'read-password\n');
      await writeFile(join(dir, 'enable'), 'enable-password\n');
      // Registered by the entry itself, then read back.
      getFleetServiceById.mockResolvedValueOnce(null).mockResolvedValue({ serviceId: 'rspamd', serviceType: 'rspamd' });
      getRspamdSettings.mockResolvedValue(stored());
    });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    it('gets its directories and the passwords its files hold', async () => {
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({ storeDir: '/mnt/rspamd/store', trainingDir: '/mnt/rspamd/store/training',
        controllerPasswordFile: join(dir, 'controller'), enablePasswordFile: join(dir, 'enable') });
      await bootstrapFleetServicesFromConfig();

      expect(createFleetService).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'rspamd', controllerUrl: 'http://spam-backend:11334' }));
      expect(updateRspamdSettings).toHaveBeenCalledWith({ serviceId: 'rspamd', rspamdStoreDir: '/mnt/rspamd/store',
        rspamdTrainingDir: '/mnt/rspamd/store/training', rspamdControllerPassword: 'read-password', rspamdEnablePassword: 'enable-password' });
      // No password reaches the log.
      expect(JSON.stringify([logger.info, logger.warn, logger.error].map(log => vi.mocked(log).mock.calls))).not.toMatch(/read-password|enable-password/);
    });

    it('keeps directories an operator set and follows a rotated password file', async () => {
      getRspamdSettings.mockResolvedValue(stored({ rspamdStoreDir: '/srv/store', rspamdTrainingDir: '/srv/training',
        rspamdControllerPassword: 'read-password', rspamdEnablePassword: 'old-enable-password' }));
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({ storeDir: '/mnt/rspamd/store', trainingDir: '/mnt/rspamd/store/training',
        controllerPasswordFile: join(dir, 'controller'), enablePasswordFile: join(dir, 'enable') });
      await bootstrapFleetServicesFromConfig();

      expect(updateRspamdSettings).toHaveBeenCalledWith({ serviceId: 'rspamd', rspamdEnablePassword: 'enable-password' });
    });

    it('changes nothing when everything is as the entry says', async () => {
      getRspamdSettings.mockResolvedValue(stored({ rspamdStoreDir: '/mnt/rspamd/store', rspamdTrainingDir: '/mnt/rspamd/store/training',
        rspamdControllerPassword: 'read-password', rspamdEnablePassword: 'enable-password' }));
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({ storeDir: '/mnt/rspamd/store', trainingDir: '/mnt/rspamd/store/training',
        controllerPasswordFile: join(dir, 'controller'), enablePasswordFile: join(dir, 'enable') });
      await bootstrapFleetServicesFromConfig();

      expect(updateRspamdSettings).not.toHaveBeenCalled();
    });

    it('keeps the stored password when a file is missing, empty or a directory', async () => {
      getRspamdSettings.mockResolvedValue(stored({ rspamdControllerPassword: 'typed-in', rspamdEnablePassword: 'typed-in-too' }));
      await writeFile(join(dir, 'enable'), '\n');
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({ controllerPasswordFile: join(dir, 'absent'), enablePasswordFile: join(dir, 'enable') });
      await bootstrapFleetServicesFromConfig();
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({ controllerPasswordFile: dir });
      await bootstrapFleetServicesFromConfig();

      expect(updateRspamdSettings).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('Rspamd password file cannot be read; the stored password is kept', expect.objectContaining({ serviceId: 'rspamd' }));
      expect(logger.warn).toHaveBeenCalledWith('Rspamd password file is empty; the stored password is kept', expect.objectContaining({ serviceId: 'rspamd' }));
    });

    it('leaves a plain entry as it was: no settings are read or written', async () => {
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = entry({});
      await bootstrapFleetServicesFromConfig();
      expect(getRspamdSettings).not.toHaveBeenCalled();
      expect(updateRspamdSettings).not.toHaveBeenCalled();
    });

    it('does not apply Rspamd settings to another kind of service', async () => {
      getFleetServiceById.mockReset().mockResolvedValue({ serviceId: 'suite-redis', serviceType: 'redis' });
      process.env.FLEET_SERVICES_BOOTSTRAP_JSON = JSON.stringify([{ serviceId: 'suite-redis', trainingDir: '/mnt/rspamd/store/training' }]);
      await bootstrapFleetServicesFromConfig();
      expect(updateRspamdSettings).not.toHaveBeenCalled();
    });
  });
});
