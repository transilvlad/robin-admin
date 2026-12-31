/**
 * Provision the API key Robin's bots post reports with, from the file
 * ROBIN_INGEST_API_KEY_FILE names (in the suite, the robin_admin_ingest_api_key
 * secret alone, mounted read-only). The key holds only the reports:ingest
 * scope: it posts DMARC, TLSRPT and forensic reports and the mail users report
 * as spam or ham, and reads nothing. Idempotent: an unchanged file changes
 * nothing, and a changed one replaces the key.
 *
 * A missing, unreadable or empty file provisions nothing and leaves a key
 * provisioned before alone: revoking it would lose Robin's reports.
 */

import { provisionApiKeyFromFile } from './api-key-file-bootstrap.js';

export const REPORT_INGEST_SCOPE = 'reports:ingest';
export const REPORT_INGEST_KEY_NAME = 'Robin report ingestion (bootstrap)';

export async function bootstrapReportIngestKeyFromFile(): Promise<void> {
  await provisionApiKeyFromFile({
    env: 'ROBIN_INGEST_API_KEY_FILE',
    label: 'Report ingestion',
    name: REPORT_INGEST_KEY_NAME,
    scopes: [REPORT_INGEST_SCOPE],
  });
}
