import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModuleSummary } from '../db/queries/modules.js';

const { getConfigValue, getModuleSummaryBySlug, listModuleSummaries, getModuleLicense, probeModuleRuntime } = vi.hoisted(() => ({
  getConfigValue: vi.fn(), getModuleSummaryBySlug: vi.fn(), listModuleSummaries: vi.fn(),
  getModuleLicense: vi.fn(), probeModuleRuntime: vi.fn(),
}));
vi.mock('../db/queries/config.js', () => ({ getConfigValue, setConfigValue: vi.fn() }));
vi.mock('../db/queries/modules.js', () => ({
  getModuleSummaryBySlug, listModuleSummaries, getModuleLicense,
}));
vi.mock('./module-runtime.js', () => ({ probeModuleRuntime }));
vi.mock('./module-installer.js', () => ({
  getAvailableInstallerActions: async () => [], getInstallerUpgradeStrategy: async () => null,
}));
const summary = { slug: 'example-module', tier: 'paid', installed: false, leaseToken: null } as ModuleSummary;
const key = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  getConfigValue.mockImplementation(async (name: string) => ({
    moduleInstanceId: 'instance-1', moduleInstancePublicKeyPem: key.publicKey,
    moduleInstancePrivateKeyPem: key.privateKey, moduleSheriffPublicKeysJson: '[]',
  }[name]));
  getModuleLicense.mockResolvedValue(null);
  getModuleSummaryBySlug.mockResolvedValue(summary);
  listModuleSummaries.mockResolvedValue([summary]);
  probeModuleRuntime.mockResolvedValue({ runtimeAvailable: false, runtimeStatus: 'unknown', runtimeMessage: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('module discovery requests', () => {
  it('shares an outstanding discovery fetch across concurrent module detail requests', async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetch);
    const { getModuleForUi } = await import('./modules.js');
    const first = getModuleForUi(summary.slug);
    const second = getModuleForUi(summary.slug);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    finish(new Response(JSON.stringify({ data: { publicKeys: [] } })));
    const modules = await Promise.all([first, second]);
    expect(modules.map(module => module?.activationStatus)).toEqual(['not-installed', 'not-installed']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('starts discovery while readiness probes are pending', async () => {
    let finish!: (result: { runtimeAvailable: boolean; runtimeStatus: string; runtimeMessage: null }) => void;
    probeModuleRuntime.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: { publicKeys: [] } })));
    vi.stubGlobal('fetch', fetch);
    const { listModulesForUi } = await import('./modules.js');
    const result = listModulesForUi();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(probeModuleRuntime).toHaveBeenCalledTimes(1);
    finish({ runtimeAvailable: false, runtimeStatus: 'unknown', runtimeMessage: null });
    await expect(result).resolves.toHaveLength(1);
  });
});
