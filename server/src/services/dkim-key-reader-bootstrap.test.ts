import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { provisionApiKey, logger } = vi.hoisted(() => ({
  provisionApiKey: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../db/queries/security.js', () => ({ provisionApiKey }));
vi.mock('../logger.js', () => ({ logger }));

import { bootstrapDkimKeyReaderFromFile } from './dkim-key-reader-bootstrap.js';

describe('bootstrapDkimKeyReaderFromFile', () => {
  const ORIGINAL = process.env.ROBIN_DKIM_API_KEY_FILE;
  let dir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    provisionApiKey.mockResolvedValue('created');
    dir = await mkdtemp(join(tmpdir(), 'dkim-key-reader-'));
  });
  afterEach(async () => {
    if (ORIGINAL === undefined) delete process.env.ROBIN_DKIM_API_KEY_FILE;
    else process.env.ROBIN_DKIM_API_KEY_FILE = ORIGINAL;
    await rm(dir, { recursive: true, force: true });
  });

  it('provisions the key the file holds', async () => {
    process.env.ROBIN_DKIM_API_KEY_FILE = join(dir, 'robin_admin_dkim_api_key');
    await writeFile(process.env.ROBIN_DKIM_API_KEY_FILE, `${'ab'.repeat(32)}\n`);
    await bootstrapDkimKeyReaderFromFile();
    expect(provisionApiKey).toHaveBeenCalledWith(expect.objectContaining({ token: 'ab'.repeat(32), scopes: ['dkim:read-key'] }));
  });

  it('says how to fix a directory Docker made in place of a missing file, and provisions nothing', async () => {
    process.env.ROBIN_DKIM_API_KEY_FILE = join(dir, 'robin_admin_dkim_api_key');
    await mkdir(process.env.ROBIN_DKIM_API_KEY_FILE);
    await bootstrapDkimKeyReaderFromFile();
    expect(provisionApiKey).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('is a directory, made by Docker'), { file: process.env.ROBIN_DKIM_API_KEY_FILE });
  });
});
