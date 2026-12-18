import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as rspamdQueries from '../db/queries/rspamd.js';
import { createAuditEntry } from '../db/queries/audit.js';
import { dkimDnsMatches, dkimRecordPublicKey, promoteIfReady, promoteReadyDkimSelectors } from './rspamd-dkim-staging.js';

vi.mock('../db/queries/rspamd.js', () => ({
  listStagedSelectors: vi.fn(),
  promoteStagedSelector: vi.fn(),
  recordStagedSelectorChecks: vi.fn(),
}));

vi.mock('../db/queries/audit.js', () => ({
  createAuditEntry: vi.fn(async () => ({})),
}));

vi.mock('./fleet-agent-sync.js', () => ({
  checkRobinDkimKeyDelivery: vi.fn(),
}));

const mockPromote = vi.mocked(rspamdQueries.promoteStagedSelector);
const mockRecord = vi.mocked(rspamdQueries.recordStagedSelectorChecks);
const mockListStaged = vi.mocked(rspamdQueries.listStagedSelectors);

const staged = {
  id: 9,
  domainId: 3,
  domain: 'example.test',
  signDomain: 'example.test',
  selector: '20261218',
  publicKeyTxt: 'v=DKIM1; k=rsa; p=MIIBIjANBgkqh',
  publicKeyP: 'MIIBIjANBgkqh',
  algorithm: 'rsa',
  keyBits: 2048,
  state: 'staged' as const,
  hasPrivateKey: true,
  activatedAt: null,
  retiredAt: null,
  purgeAfter: null,
  privateKeyDeletedAt: null,
  dnsVerifiedAt: null,
  deliveredAt: null,
  createdAt: new Date('2026-12-18T00:00:00Z'),
};

const published = vi.fn(async () => [['v=DKIM1; k=rsa; ', 'p=MIIBIjAN', 'Bgkqh']]);
const delivered = vi.fn(async () => ({ mode: 'agent' as const, delivered: true, pending: [] }));
const notDelivered = vi.fn(async () => ({ mode: 'agent' as const, delivered: false, pending: ['Robin 1'] }));

beforeEach(() => {
  vi.clearAllMocks();
  mockPromote.mockResolvedValue({ ...staged, state: 'active' });
  mockRecord.mockResolvedValue(undefined);
});

describe('DKIM DNS check', () => {
  it('reads the p= tag of a record', () => {
    expect(dkimRecordPublicKey('v=DKIM1; k=rsa; p=AB CD')).toBe('ABCD');
    expect(dkimRecordPublicKey('v=DKIM1;P=xyz')).toBe('xyz');
    expect(dkimRecordPublicKey('v=spf1 -all')).toBeNull();
  });

  it('matches a record split into strings, at the selector\'s name', async () => {
    await expect(dkimDnsMatches('20261218', 'example.test', 'MIIBIjANBgkqh', published)).resolves.toBe(true);
    expect(published).toHaveBeenCalledWith('20261218._domainkey.example.test');
  });

  it('does not match another key, an empty key, or a lookup that fails', async () => {
    await expect(dkimDnsMatches('s', 'example.test', 'OTHER', published)).resolves.toBe(false);
    await expect(dkimDnsMatches('s', 'example.test', '', published)).resolves.toBe(false);
    await expect(dkimDnsMatches('s', 'example.test', 'MIIBIjANBgkqh', async () => {
      throw Object.assign(new Error('queryTxt ENOTFOUND'), { code: 'ENOTFOUND' });
    })).resolves.toBe(false);
  });
});

describe('DKIM staged key promotion', () => {
  it('promotes once the record is published and the signers have the key', async () => {
    const result = await promoteIfReady(staged, { lookup: published, checkDelivery: delivered });
    expect(result.promoted).toMatchObject({ state: 'active' });
    expect(mockPromote).toHaveBeenCalledWith(9);
    expect(mockRecord).toHaveBeenCalledWith(9, { dnsVerified: true, delivered: true });
    expect(createAuditEntry).toHaveBeenCalledWith(
      null, 'rspamd.dkim_key_promote', 'rspamd_dkim_selector', '9', null,
      expect.objectContaining({ automatic: true, selector: '20261218' }), null,
    );
  });

  it('waits while the record is missing', async () => {
    const result = await promoteIfReady(staged, { lookup: async () => [], checkDelivery: delivered });
    expect(result.promoted).toBeNull();
    expect(mockPromote).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(9, { dnsVerified: false, delivered: true });
  });

  it('waits while a signer does not have the key', async () => {
    const result = await promoteIfReady(staged, { lookup: published, checkDelivery: notDelivered });
    expect(result.promoted).toBeNull();
    expect(result.check.delivery.pending).toEqual(['Robin 1']);
    expect(mockPromote).not.toHaveBeenCalled();
  });

  it('checks every staged key even when one fails', async () => {
    mockListStaged.mockResolvedValue([{ ...staged, id: 1 }, { ...staged, id: 2 }]);
    const checkDelivery = vi.fn()
      .mockRejectedValueOnce(new Error('database went away'))
      .mockResolvedValueOnce({ mode: 'direct', delivered: true, pending: [] });

    await expect(promoteReadyDkimSelectors({ lookup: published, checkDelivery })).resolves.toBe(1);
    expect(mockPromote).toHaveBeenCalledTimes(1);
    expect(mockPromote).toHaveBeenCalledWith(2);
  });
});
