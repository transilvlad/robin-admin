/**
 * Where an administrator's mail ends up, against the mail tables of a REAL
 * Postgres. Skipped by default; run like the other *.integration.test.ts files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expandAdminAddresses } from '../../middleware/admin-mailbox-guard.js';
import { closePool, query } from '../connection.js';
import { listMailRoutes } from './aliases.js';

const TABLES = ['mail_domains', 'auto_aliases', 'aliases', 'users'];
const reached = async () => [...(await expandAdminAddresses(['Boss@Example.test'])) ?? []].sort();
const add = (table: 'aliases' | 'auto_aliases', source: string, destination: string) =>
  query(`INSERT INTO ${table} (source, destination) VALUES ($1, $2)`, [source, destination]);

describe.skipIf(process.env.ROLLUP_IT_DB !== '1')('mail routes (integration)', () => {
  let created = false;
  beforeAll(async () => {
    // Fails, and drops nothing, where a mail server's tables already exist.
    await query(`
      CREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(320) UNIQUE NOT NULL, password TEXT NOT NULL DEFAULT 'x');
      CREATE TABLE aliases (id SERIAL PRIMARY KEY, source VARCHAR(320) NOT NULL, destination TEXT NOT NULL);
      CREATE TABLE auto_aliases (id SERIAL PRIMARY KEY, source VARCHAR(320) NOT NULL, destination TEXT NOT NULL);
      CREATE TABLE mail_domains (domain VARCHAR(253) PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT true,
        plus_addressing BOOLEAN NOT NULL DEFAULT false, catch_all VARCHAR(320));
    `);
    created = true;
  });
  beforeEach(async () => { for (const table of TABLES) await query(`DELETE FROM ${table}`); });
  afterAll(async () => {
    if (created) for (const table of TABLES) await query(`DROP TABLE IF EXISTS ${table}`);
    await closePool();
  });

  it('follows aliases, auto aliases, domain aliases and the catch-all to the end', async () => {
    await add('aliases', 'BOSS@example.test', 'team@example.test');
    await add('auto_aliases', '%@example.test', '%@corp.test');
    await query("INSERT INTO mail_domains (domain, catch_all) VALUES ('corp.test', 'final@corp.test')");
    await query("INSERT INTO users (email) VALUES ('final@corp.test')");
    expect(await reached()).toEqual(['boss@example.test', 'final@corp.test', 'team@corp.test', 'team@example.test']);
  });

  it('takes a pattern and a catch-all only for an address that is no mailbox', async () => {
    await add('auto_aliases', 'b_ss@%', 'other@corp.test');
    await query("INSERT INTO mail_domains (domain, catch_all) VALUES ('example.test', 'all@example.test')");
    expect(await reached()).toEqual(['all@example.test', 'boss@example.test', 'other@corp.test']);
    await query("INSERT INTO users (email) VALUES ('boss@example.test')");
    expect(await reached()).toEqual(['boss@example.test']);
  });

  it('knows bare and @domain sources, and an explicit alias before them', async () => {
    await add('aliases', 'boss', 'bare@corp.test');
    await add('aliases', '@example.test', '@corp.test');
    expect(await reached()).toEqual(['bare@corp.test', 'boss@corp.test', 'boss@example.test']);
    await add('aliases', 'boss@example.test', 'direct@corp.test');
    expect(await reached()).toEqual(['boss@example.test', 'direct@corp.test']);
  });

  it('survives a pattern with a backslash and an install without the optional tables or the mailbox table', async () => {
    await add('auto_aliases', 'boss\\', 'x@corp.test');
    expect(await listMailRoutes(['boss@example.test'])).toEqual([]);
    await query('DROP TABLE mail_domains; DROP TABLE auto_aliases;');
    await query("INSERT INTO aliases (source, destination) VALUES ('boss@example.test', 'a@corp.test')");
    expect(await listMailRoutes(['boss@example.test'])).toEqual([{ address: 'boss@example.test', destination: 'a@corp.test' }]);
    // Mailboxes kept elsewhere: aliases are still followed, and no address is a mailbox.
    await query('DROP TABLE users');
    expect(await listMailRoutes(['boss@example.test'])).toEqual([{ address: 'boss@example.test', destination: 'a@corp.test' }]);
    expect(await reached()).toEqual(['a@corp.test', 'boss@example.test']);
    await query('DROP TABLE aliases');
    expect(await listMailRoutes(['boss@example.test'])).toEqual([]);
  });
});
