/**
 * Provision an API key from a file, for a client that holds the same file: in
 * the suite, a secret made by Robin's .suite/init-secrets.sh and mounted
 * read-only into both. Idempotent: an unchanged file changes nothing, and a
 * changed one replaces the key.
 *
 * A missing, unreadable or empty file provisions nothing and leaves a key
 * provisioned before alone: revoking it would stop the client.
 */

import { readFile } from 'fs/promises';
import { provisionApiKey } from '../db/queries/security.js';
import { logger } from '../logger.js';

const MIN_TOKEN_LENGTH = 32;

export interface ApiKeyFile {
  /** The environment variable that names the file. */
  env: string;
  /** What the key is for, as the log lines name it. */
  label: string;
  /** The name of the provisioned key. */
  name: string;
  scopes: string[];
}

export async function provisionApiKeyFromFile({ env, label, name, scopes }: ApiKeyFile): Promise<void> {
  const file = process.env[env]?.trim();
  if (!file) {
    logger.info(`${env} is not set; no ${label} API key is provisioned`);
    return;
  }
  let token: string;
  try {
    token = (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') {
      // Docker Desktop creates a directory in place of a bind-mounted file
      // that was missing when the container was created.
      logger.warn(`${label} API key file is a directory, made by Docker because the file did not exist when Robin Admin was created; remove it, run Robin's .suite/init-secrets.sh, and recreate Robin Admin. No key is provisioned from it`, { file });
      return;
    }
    logger.warn(`${label} API key file cannot be read; no key is provisioned from it`, {
      file,
      error: (error as Error).message,
    });
    return;
  }
  if (!token) {
    logger.warn(`${label} API key file is empty; no key is provisioned from it`, { file });
    return;
  }
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
    logger.warn(`${label} API key file must hold one token of at least ${MIN_TOKEN_LENGTH} characters; no key is provisioned from it`, { file });
    return;
  }
  try {
    const outcome = await provisionApiKey({ name, token, role: 'viewer', scopes });
    if (outcome !== 'unchanged') {
      logger.info(`${label} API key ${outcome} from ${env}`, { file });
    }
  } catch (error) {
    logger.error(`Failed to provision the ${label} API key`, { file, error: (error as Error).message });
  }
}
