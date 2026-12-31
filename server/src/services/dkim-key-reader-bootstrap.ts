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

import { provisionApiKeyFromFile } from './api-key-file-bootstrap.js';

export const DKIM_KEY_READER_SCOPE = 'dkim:read-key';
export const DKIM_KEY_READER_NAME = 'Robin DKIM key reader (bootstrap)';

export async function bootstrapDkimKeyReaderFromFile(): Promise<void> {
  await provisionApiKeyFromFile({
    env: 'ROBIN_DKIM_API_KEY_FILE',
    label: 'DKIM key reader',
    name: DKIM_KEY_READER_NAME,
    scopes: [DKIM_KEY_READER_SCOPE],
  });
}
