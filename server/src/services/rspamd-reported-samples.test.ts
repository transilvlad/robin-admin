import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ingestReportedSample, ReportedSampleLimitError, RspamdNotConfiguredError } from './rspamd.js';
import * as queries from '../db/queries/rspamd.js';
import { logger } from '../logger.js';

vi.mock('../db/connection.js', async (original) => ({
  ...await original<typeof import('../db/connection.js')>(), query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
}));
vi.mock('../db/queries/rspamd.js', async (original) => ({
  ...await original<typeof import('../db/queries/rspamd.js')>(),
  getRspamdSettings: vi.fn(),
  getTrainingSampleByHash: vi.fn(),
  getTrainingSample: vi.fn(),
  createTrainingSample: vi.fn(),
  updateTrainingSampleLearning: vi.fn(),
  countReportedSamplesSince: vi.fn(),
  listReportedSamplesOver: vi.fn(),
  deleteTrainingSample: vi.fn(),
}));

describe('a message reported by a mail user', () => {
  const message = Buffer.from('From: seller@spam.example.net\r\nSubject: Offer\r\n\r\nBuy now.\r\n');
  const hash = createHash('sha256').update(message).digest('hex');
  const report = { reportedBy: 'pepper@example.com', reportAddress: 'reportSpam@example.com' };
  const sample = (over: Record<string, unknown> = {}) => ({ id: 7, label: 'spam', learnStatus: 'learned', contentHash: hash, ...over }) as never;
  let dir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reported-'));
    vi.mocked(queries.getRspamdSettings).mockResolvedValue({
      rspamdTrainingDir: dir, rspamdControllerUrl: 'http://rspamd.test:11334',
    } as never);
    vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(null);
    vi.mocked(queries.createTrainingSample).mockResolvedValue(sample({ learnStatus: 'pending' }));
    vi.mocked(queries.getTrainingSample).mockImplementation(async () => sample());
    vi.mocked(queries.countReportedSamplesSince).mockResolvedValue(0);
    vi.mocked(queries.listReportedSamplesOver).mockResolvedValue([]);
    fetchMock = vi.fn(async () => new Response('{"success":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('is kept under its hash with who reported it, and learned', async () => {
    const result = await ingestReportedSample('spam', message, report, 'rspamd-2');

    expect(result.outcome).toBe('learned');
    expect(queries.getRspamdSettings).toHaveBeenCalledWith('rspamd-2');
    expect(await fs.readFile(path.join(dir, 'samples', `${hash}.eml`))).toEqual(message);
    expect(queries.createTrainingSample).toHaveBeenCalledWith(expect.objectContaining({
      importId: null, contentHash: hash, label: 'spam', filename: `reported-${hash.slice(0, 12)}.eml`,
      storedRelpath: path.join('samples', `${hash}.eml`), sizeBytes: message.byteLength, ...report,
    }));
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://rspamd.test:11334/learnspam');
    expect(queries.updateTrainingSampleLearning).toHaveBeenCalledWith(7, { status: 'learned' });
  });

  it('is learned with the enable password, which Rspamd asks for when one is set', async () => {
    const settings = { rspamdTrainingDir: dir, rspamdControllerUrl: 'http://rspamd.test:11334', rspamdControllerPassword: 'read' };
    vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdEnablePassword: 'enable' } as never);
    await ingestReportedSample('spam', message, report);
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('Password')).toBe('enable');

    vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdEnablePassword: '' } as never);
    await ingestReportedSample('spam', message, report);
    expect(new Headers(fetchMock.mock.calls[1][1].headers).get('Password')).toBe('read');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('when Rspamd refuses the enable password kept here', () => {
    const settings = {
      rspamdControllerUrl: 'http://rspamd.test:11334', rspamdControllerPassword: 'read', rspamdEnablePassword: 'stale',
    };
    const passwords = () => fetchMock.mock.calls.map((call) => new Headers(call[1].headers).get('Password'));
    const refuseAllBut = (accepted: string | null) => fetchMock.mockImplementation(async (_url: string, init: RequestInit) => (
      new Headers(init.headers).get('Password') === accepted
        ? new Response('{"success":true}', { status: 200 })
        : new Response('{"error":"Unauthorized"}', { status: 401 })));
    beforeEach(() => {
      vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdTrainingDir: dir } as never);
    });

    it.each([401, 403])('learns with the read password after a %i', async (status) => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => (
        new Headers(init.headers).get('Password') === 'read'
          ? new Response('{"success":true}', { status: 200 })
          : new Response('denied', { status })));
      const result = await ingestReportedSample('spam', message, report);

      expect(result.outcome).toBe('learned');
      expect(passwords()).toEqual(['stale', 'read']);
      // The same message to the same endpoint, the second time.
      expect(String(fetchMock.mock.calls[1][0])).toBe('http://rspamd.test:11334/learnspam');
      expect(fetchMock.mock.calls[1][1].body).toEqual(message);
    });

    it('reports the refusal when the read password is refused too', async () => {
      refuseAllBut(null);
      const result = await ingestReportedSample('spam', message, report);

      expect(result).toMatchObject({ outcome: 'failed', error: expect.stringContaining('(401)') });
      expect(passwords()).toEqual(['stale', 'read']);
    });

    it('does not ask twice with one password, or again for another failure', async () => {
      vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdEnablePassword: 'read', rspamdTrainingDir: dir } as never);
      refuseAllBut(null);
      await ingestReportedSample('spam', message, report);
      expect(passwords()).toEqual(['read']);

      fetchMock.mockClear();
      vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdControllerPassword: '', rspamdTrainingDir: dir } as never);
      await ingestReportedSample('spam', message, report);
      expect(passwords()).toEqual(['stale']);

      fetchMock.mockClear();
      vi.mocked(queries.getRspamdSettings).mockResolvedValue({ ...settings, rspamdTrainingDir: dir } as never);
      fetchMock.mockResolvedValue(new Response('down', { status: 503 }));
      await ingestReportedSample('spam', message, report);
      expect(passwords()).toEqual(['stale']);
    });
  });

  describe('limits on what reports add', () => {
    it('refuses a new sample from a reporter who added the day\'s allowance, and keeps nothing of it', async () => {
      vi.mocked(queries.countReportedSamplesSince).mockResolvedValue(200);
      const before = Date.now();
      await expect(ingestReportedSample('spam', message, report)).rejects.toThrow(ReportedSampleLimitError);

      const [reporter, since] = vi.mocked(queries.countReportedSamplesSince).mock.calls[0];
      expect(reporter).toBe('pepper@example.com');
      expect(before - since.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
      expect(before - since.getTime()).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 1000);
      expect(queries.createTrainingSample).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(fs.access(path.join(dir, 'samples', `${hash}.eml`))).rejects.toThrow();
    });

    it('takes the last sample under the allowance', async () => {
      vi.mocked(queries.countReportedSamplesSince).mockResolvedValue(199);
      expect((await ingestReportedSample('spam', message, report)).outcome).toBe('learned');
    });

    it('counts senders who were not signed in together', async () => {
      vi.mocked(queries.countReportedSamplesSince).mockResolvedValue(200);
      await expect(ingestReportedSample('spam', message, { reportedBy: null, reportAddress: 'reportSpam@example.com' }))
        .rejects.toThrow('Senders who are not signed in reported more than 200 messages in a day');
      expect(vi.mocked(queries.countReportedSamplesSince).mock.calls[0][0]).toBeNull();
    });

    it('does not count a report of a message already kept', async () => {
      vi.mocked(queries.countReportedSamplesSince).mockResolvedValue(200);
      vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample());
      expect((await ingestReportedSample('spam', message, report)).outcome).toBe('known');
      vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample({ learnStatus: 'failed' }));
      expect((await ingestReportedSample('spam', message, report)).outcome).toBe('learned');
      expect(queries.countReportedSamplesSince).not.toHaveBeenCalled();
    });

    it('removes the oldest reported samples over the number kept, with their files', async () => {
      await fs.mkdir(path.join(dir, 'samples'), { recursive: true });
      const old = path.join('samples', `${'a'.repeat(64)}.eml`);
      await fs.writeFile(path.join(dir, old), 'old');
      vi.mocked(queries.listReportedSamplesOver).mockResolvedValue([
        { id: 3, storedRelpath: old },
        // Its file is gone already: the row still goes.
        { id: 2, storedRelpath: path.join('samples', `${'b'.repeat(64)}.eml`) },
      ]);
      const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);

      expect((await ingestReportedSample('spam', message, report)).outcome).toBe('learned');

      expect(queries.listReportedSamplesOver).toHaveBeenCalledWith(20000);
      expect(vi.mocked(queries.deleteTrainingSample).mock.calls).toEqual([[3], [2]]);
      await expect(fs.access(path.join(dir, old))).rejects.toThrow();
      // The sample just reported stays.
      expect(await fs.readFile(path.join(dir, 'samples', `${hash}.eml`))).toEqual(message);
      expect(info).toHaveBeenCalledWith('Removed 2 of the oldest reported samples, over the 20000 kept');
      info.mockRestore();
    });

    it('removes nothing under the number kept, or for a report that added no sample', async () => {
      await ingestReportedSample('spam', message, report);
      expect(queries.deleteTrainingSample).not.toHaveBeenCalled();

      vi.mocked(queries.listReportedSamplesOver).mockClear();
      vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample());
      await ingestReportedSample('spam', message, report);
      vi.mocked(queries.createTrainingSample).mockResolvedValue(null);
      vi.mocked(queries.getTrainingSampleByHash).mockResolvedValueOnce(null);
      await ingestReportedSample('spam', message, report);
      expect(queries.listReportedSamplesOver).not.toHaveBeenCalled();
    });

    it('keeps the report when the oldest cannot be removed, or name a file outside the training directory', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      vi.mocked(queries.listReportedSamplesOver).mockRejectedValue(new Error('database down'));
      expect((await ingestReportedSample('spam', message, report)).outcome).toBe('learned');
      expect(warn).toHaveBeenCalledWith('Could not remove the oldest reported samples', { error: 'database down' });

      const outside = path.join(dir, '..', `outside-${hash.slice(0, 8)}.eml`);
      await fs.writeFile(outside, 'not a sample');
      vi.mocked(queries.listReportedSamplesOver).mockResolvedValue([{ id: 4, storedRelpath: path.join('..', path.basename(outside)) }]);
      expect((await ingestReportedSample('ham', Buffer.from('another message'), report)).outcome).toBe('learned');
      expect(await fs.readFile(outside, 'utf8')).toBe('not a sample');
      expect(queries.deleteTrainingSample).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('A reported sample names a file outside the training directory; it is left', { id: 4 });
      await fs.rm(outside, { force: true });
      warn.mockRestore();
    });
  });

  it('is kept as failed when Rspamd does not learn it', async () => {
    fetchMock.mockResolvedValue(new Response('down', { status: 503 }));
    const result = await ingestReportedSample('ham', message, report);

    expect(result.outcome).toBe('failed');
    expect(queries.updateTrainingSampleLearning).toHaveBeenCalledWith(7, expect.objectContaining({ status: 'failed' }));
  });

  it('is not learned twice once it is in the corpus as learned', async () => {
    vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample());
    const result = await ingestReportedSample('spam', message, report);

    expect(result).toMatchObject({ outcome: 'known' });
    expect(result.conflict).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queries.createTrainingSample).not.toHaveBeenCalled();
  });

  it('is learned now when it was kept before but never learned', async () => {
    vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample({ learnStatus: 'failed' }));
    const result = await ingestReportedSample('spam', message, report);

    expect(result.outcome).toBe('learned');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queries.createTrainingSample).not.toHaveBeenCalled();
    expect(queries.updateTrainingSampleLearning).toHaveBeenCalledWith(7, { status: 'learned' });
  });

  it('keeps the label of a sample reported the other way, and says so', async () => {
    vi.mocked(queries.getTrainingSampleByHash).mockResolvedValue(sample({ learnStatus: 'failed' }));
    const result = await ingestReportedSample('ham', message, report);

    expect(result).toMatchObject({ outcome: 'known', conflict: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queries.updateTrainingSampleLearning).not.toHaveBeenCalled();
  });

  it('leaves a report that lost the race to store the same message to the one that won', async () => {
    vi.mocked(queries.createTrainingSample).mockResolvedValue(null);
    expect((await ingestReportedSample('spam', message, report)).outcome).toBe('known');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is refused when the Rspamd service has no training directory', async () => {
    vi.mocked(queries.getRspamdSettings).mockResolvedValue({ rspamdTrainingDir: '' } as never);
    await expect(ingestReportedSample('spam', message, report)).rejects.toThrow('Rspamd training directory is not configured');
    // The class the route answers 503 for.
    await expect(ingestReportedSample('spam', message, report)).rejects.toBeInstanceOf(RspamdNotConfiguredError);
    expect(queries.createTrainingSample).not.toHaveBeenCalled();
  });
});
