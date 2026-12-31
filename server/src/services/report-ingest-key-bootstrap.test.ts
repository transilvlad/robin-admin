import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { provisionApiKey, logger } = vi.hoisted(() => ({
  provisionApiKey: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../db/queries/security.js', () => ({ provisionApiKey }));
vi.mock('../logger.js', () => ({ logger }));

import { bootstrapReportIngestKeyFromFile } from './report-ingest-key-bootstrap.js';

describe('bootstrapReportIngestKeyFromFile', () => {
  const ORIGINAL = process.env.ROBIN_INGEST_API_KEY_FILE;
  let dir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    provisionApiKey.mockResolvedValue('created');
    dir = await mkdtemp(join(tmpdir(), 'report-ingest-key-'));
    process.env.ROBIN_INGEST_API_KEY_FILE = join(dir, 'robin_admin_ingest_api_key');
  });
  afterEach(async () => {
    if (ORIGINAL === undefined) delete process.env.ROBIN_INGEST_API_KEY_FILE;
    else process.env.ROBIN_INGEST_API_KEY_FILE = ORIGINAL;
    await rm(dir, { recursive: true, force: true });
  });

  it('provisions the key the file holds, for ingesting reports and nothing else', async () => {
    await writeFile(process.env.ROBIN_INGEST_API_KEY_FILE!, `${'cd'.repeat(32)}\n`);
    await bootstrapReportIngestKeyFromFile();
    expect(provisionApiKey).toHaveBeenCalledWith({ name: 'Robin report ingestion (bootstrap)', token: 'cd'.repeat(32),
      role: 'viewer', scopes: ['reports:ingest'] });
    expect(logger.info).toHaveBeenCalledWith('Report ingestion API key created from ROBIN_INGEST_API_KEY_FILE', expect.anything());
  });

  it('provisions nothing from a missing file, a short token or no file name', async () => {
    await bootstrapReportIngestKeyFromFile();
    await writeFile(process.env.ROBIN_INGEST_API_KEY_FILE!, 'short\n');
    await bootstrapReportIngestKeyFromFile();
    delete process.env.ROBIN_INGEST_API_KEY_FILE;
    await bootstrapReportIngestKeyFromFile();
    expect(provisionApiKey).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
