import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ingestReportedSample } from './rspamd.js';
import * as queries from '../db/queries/rspamd.js';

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
  });
});
