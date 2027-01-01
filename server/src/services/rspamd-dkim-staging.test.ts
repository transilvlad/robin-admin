import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as rspamdQueries from '../db/queries/rspamd.js';
import { createAuditEntry } from '../db/queries/audit.js';
import { dkimDnsMatches, dkimRecordPublicKey, promoteIfReady, promoteReadyDkimSelectors } from './rspamd-dkim-staging.js';
import { logger } from '../logger.js';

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

  describe('a key that waiting alone may not promote', () => {
    const HELD = 'DKIM key is not promoted: its DNS record is published, but a signer cannot be seen to have it';
    const held = (reason: string, pending = ['Rspamd 1']) => vi.fn(async () => ({ mode: 'agent' as const, delivered: false, pending, reason }));
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger); });
    afterEach(() => warn.mockRestore());
    const heldWarnings = () => warn.mock.calls.filter(([message]) => message === HELD);

    it('is named in the log with what holds it, once', async () => {
      const key = { ...staged, id: 21 };
      for (let run = 0; run < 3; run += 1) {
        expect((await promoteIfReady(key, { lookup: published, checkDelivery: held('no config agent') })).promoted).toBeNull();
      }
      expect(heldWarnings()).toEqual([[HELD, { domain: 'example.test', selector: '20261218', pending: ['Rspamd 1'], reason: 'no config agent' }]]);
      expect(mockPromote).not.toHaveBeenCalled();
    });

    it('is named again when what holds it changes, or after it was free to go', async () => {
      const key = { ...staged, id: 22 };
      await promoteIfReady(key, { lookup: published, checkDelivery: held('first') });
      await promoteIfReady(key, { lookup: published, checkDelivery: held('second') });
      expect(heldWarnings()).toHaveLength(2);

      await promoteIfReady(key, { lookup: published, checkDelivery: delivered });
      await promoteIfReady(key, { lookup: published, checkDelivery: held('second') });
      expect(heldWarnings()).toHaveLength(3);
    });

    it('is not logged while its record is unpublished, or while a signer is only catching up', async () => {
      await promoteIfReady({ ...staged, id: 23 }, { lookup: async () => [], checkDelivery: held('no config agent') });
      await promoteIfReady({ ...staged, id: 24 }, { lookup: published, checkDelivery: notDelivered });
      expect(heldWarnings()).toEqual([]);
    });

    it('is logged by the maintenance run, for each such key', async () => {
      mockListStaged.mockResolvedValue([{ ...staged, id: 25 }, { ...staged, id: 26, selector: 'other' }]);
      await expect(promoteReadyDkimSelectors({ lookup: published, checkDelivery: held('no signer is known') })).resolves.toBe(0);
      expect(heldWarnings().map(([, meta]) => (meta as { selector: string }).selector)).toEqual(['20261218', 'other']);
    });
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
