/**
 * Provision the API key Robin reads its DKIM signing keys with, from the file
 * ROBIN_DKIM_API_KEY_FILE names (in the suite, the robin_admin_dkim_api_key
 * secret alone, mounted read-only). The key holds only the dkim:read-key
 * scope, so it reads signing keys and nothing else. Idempotent: an unchanged file
 * changes nothing, and a changed one replaces the key.
 *
 * A missing, unreadable or empty file provisions nothing and leaves a key
 * provisioned before alone: revoking it would stop Robin signing.
 */

import { readFile } from 'fs/promises';
import { provisionApiKey } from '../db/queries/security.js';
import { logger } from '../logger.js';

export const DKIM_KEY_READER_SCOPE = 'dkim:read-key';
export const DKIM_KEY_READER_NAME = 'Robin DKIM key reader (bootstrap)';
const MIN_TOKEN_LENGTH = 32;

export async function bootstrapDkimKeyReaderFromFile(): Promise<void> {
  const file = process.env.ROBIN_DKIM_API_KEY_FILE?.trim();
  if (!file) {
    logger.info('ROBIN_DKIM_API_KEY_FILE is not set; no DKIM key reader API key is provisioned');
    return;
  }
  let token: string;
  try {
    token = (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') {
      // Docker Desktop creates a directory in place of a bind-mounted file
      // that was missing when the container was created.
      logger.warn('DKIM key reader API key file is a directory, made by Docker because the file did not exist when Robin Admin was created; remove it, run Robin\'s .suite/init-secrets.sh, and recreate Robin Admin. No key is provisioned from it', { file });
      return;
    }
    logger.warn('DKIM key reader API key file cannot be read; no key is provisioned from it', {
      file,
      error: (error as Error).message,
    });
    return;
  }
  if (!token) {
    logger.warn('DKIM key reader API key file is empty; no key is provisioned from it', { file });
    return;
  }
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
    logger.warn(`DKIM key reader API key file must hold one token of at least ${MIN_TOKEN_LENGTH} characters; no key is provisioned from it`, { file });
    return;
  }
  try {
    const outcome = await provisionApiKey({
      name: DKIM_KEY_READER_NAME,
      token,
      role: 'viewer',
      scopes: [DKIM_KEY_READER_SCOPE],
    });
    if (outcome !== 'unchanged') {
      logger.info(`DKIM key reader API key ${outcome} from ROBIN_DKIM_API_KEY_FILE`, { file });
    }
  } catch (error) {
    logger.error('Failed to provision the DKIM key reader API key', { file, error: (error as Error).message });
  }
}
