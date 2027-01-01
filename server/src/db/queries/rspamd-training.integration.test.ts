/**
 * Integration test for the Rspamd training queries against a REAL Postgres
 * (the unit suite mocks the driver, which hid a parameter-type error). Skipped
 * by default; run like the other *.integration.test.ts files, one at a time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeSchema } from '../schema.js';
import { closePool, query } from '../connection.js';
import {
  countReportedSamplesSince,
  createTrainingImport,
  createTrainingSample,
  listReportedSamplesOver,
  getTrainingSample,
  listTrainingSamples,
  relabelTrainingSample,
  updateTrainingSampleLearning,
} from './rspamd.js';

const RUN = process.env.ROLLUP_IT_DB === '1';

describe.skipIf(!RUN)('rspamd training queries (integration)', () => {
  beforeAll(async () => {
    await initializeSchema();
    await query('DELETE FROM rspamd_training_samples');
  });
  afterAll(async () => {
    await query('DELETE FROM rspamd_training_samples');
    await closePool();
  });

  it('stores a sample and records its learn outcome', async () => {
    const job = await createTrainingImport({ sourceFilename: 'a.eml', label: 'ham', createdBy: null, totalFiles: 1 });
    const sample = await createTrainingSample({
      importId: Number(job.id), filename: 'a.eml', contentHash: 'a'.repeat(64), label: 'ham',
      sourceType: 'eml', storedRelpath: 'samples/a.eml', sizeBytes: 10,
    });
    expect(sample).not.toBeNull();

    await updateTrainingSampleLearning(sample!.id, { status: 'failed', error: 'controller down' });
    expect(await getTrainingSample(sample!.id)).toMatchObject({ learnStatus: 'failed', learnError: 'controller down', learnedAt: null });

    await updateTrainingSampleLearning(sample!.id, { status: 'learned' });
    const learned = await getTrainingSample(sample!.id);
    expect(learned).toMatchObject({ learnStatus: 'learned', learnError: null });
    expect(learned?.learnedAt).toBeInstanceOf(Date);

    expect(await relabelTrainingSample(sample!.id, 'spam')).toMatchObject({ label: 'spam', learnStatus: 'pending' });
  });

  it('keeps who reported a sample and tells reports from imports', async () => {
    const reported = await createTrainingSample({
      importId: null, filename: 'reported-bbbbbbbbbbbb.eml', contentHash: 'b'.repeat(64), label: 'spam',
      sourceType: 'eml', storedRelpath: 'samples/b.eml', sizeBytes: 10,
      reportedBy: 'Pepper@example.com', reportAddress: 'reportSpam@example.com',
    });
    expect(reported).toMatchObject({ reportedBy: 'Pepper@example.com', reportAddress: 'reportSpam@example.com' });
    const unsigned = await createTrainingSample({
      importId: null, filename: 'reported-cccccccccccc.eml', contentHash: 'c'.repeat(64), label: 'ham',
      sourceType: 'eml', storedRelpath: 'samples/c.eml', sizeBytes: 10, reportAddress: 'reportHam@example.com',
    });
    expect(unsigned).toMatchObject({ reportedBy: null, reportAddress: 'reportHam@example.com' });

    const reports = await listTrainingSamples({ source: 'report' });
    expect(reports.samples.map(sample => sample.id).sort()).toEqual([reported!.id, unsigned!.id].sort());
    const imports = await listTrainingSamples({ source: 'import' });
    expect(imports.samples.every(sample => sample.reportAddress === null)).toBe(true);
    expect(imports.total).toBeGreaterThan(0);
    expect((await listTrainingSamples({ search: 'pepper@' })).samples.map(sample => sample.id)).toEqual([reported!.id]);
    // A relabelled report is still a report.
    expect(await relabelTrainingSample(reported!.id, 'ham')).toMatchObject({ label: 'ham', reportedBy: 'Pepper@example.com' });
  });

  it('counts a reporter\'s day, and lists the reported samples over the number kept', async () => {
    await query('DELETE FROM rspamd_training_samples');
    const add = async (hash: string, reportedBy: string | null, reportAddress: string | null, age: string) => {
      const sample = await createTrainingSample({
        importId: null, filename: `${hash}.eml`, contentHash: hash.repeat(64), label: 'spam',
        sourceType: 'eml', storedRelpath: `samples/${hash}.eml`, sizeBytes: 10, reportedBy, reportAddress,
      });
      await query(`UPDATE rspamd_training_samples SET created_at = NOW() - $2::interval WHERE id = $1`, [sample!.id, age]);
      return Number(sample!.id);
    };
    const oldest = await add('1', 'pepper@example.com', 'reportSpam@example.com', '3 days');
    const older = await add('2', 'Pepper@Example.com', 'reportSpam@example.com', '2 hours');
    const newer = await add('3', 'pepper@example.com', 'reportHam@example.com', '1 hour');
    await add('4', null, 'reportSpam@example.com', '30 minutes');
    await add('5', 'happy@example.com', 'reportSpam@example.com', '10 minutes');
    // Imported by an administrator: neither counted nor listed.
    await add('6', null, null, '5 days');

    const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
    expect(await countReportedSamplesSince('PEPPER@example.com', day)).toBe(2);
    expect(await countReportedSamplesSince('happy@example.com', day)).toBe(1);
    expect(await countReportedSamplesSince('nobody@example.com', day)).toBe(0);
    // Senders who were not signed in, together; the import is not one of theirs.
    expect(await countReportedSamplesSince(null, day)).toBe(1);
    expect(await countReportedSamplesSince('pepper@example.com', new Date(0))).toBe(3);

    expect(await listReportedSamplesOver(5)).toEqual([]);
    expect(await listReportedSamplesOver(3)).toEqual([
      { id: older, storedRelpath: 'samples/2.eml' },
      { id: oldest, storedRelpath: 'samples/1.eml' },
    ]);
    expect((await listReportedSamplesOver(0)).map((sample) => sample.id)).toContain(newer);
    expect(await listReportedSamplesOver(0)).toHaveLength(5);
  });
});
