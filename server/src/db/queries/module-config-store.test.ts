import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODULE_CONFIG_PAYLOAD_MAX_BYTES,
  ModuleConfigStoreError,
  assertModuleConfigFile,
  assertModuleConfigOwner,
  assertModuleConfigPayload,
  moduleConfigSha256,
  moduleConfigStoreTable,
  parseExpectedSha256,
  writeModuleConfigRow,
} from './module-config-store.js';
import { inTransaction } from '../transaction.js';

vi.mock('../connection.js', () => ({ query: vi.fn() }));
vi.mock('../transaction.js', () => ({ inTransaction: vi.fn() }));

/** The status a refusal carries, or null when nothing is refused. */
function refusal(run: () => unknown): number | null {
  try {
    run();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ModuleConfigStoreError);
    return (error as ModuleConfigStoreError).status;
  }
}

describe('a module settings document', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is refused with the NUL character in a string or a name, at any depth', () => {
    expect(refusal(() => assertModuleConfigPayload({ name: 'a\u0000b' }))).toBe(400);
    expect(refusal(() => assertModuleConfigPayload({ 'na\u0000me': 1 }))).toBe(400);
    expect(refusal(() => assertModuleConfigPayload({ list: [{ deep: ['fine', '\u0000'] }] }))).toBe(400);
    expect(refusal(() => assertModuleConfigPayload({ outer: { 'in\u0000ner': true } }))).toBe(400);
  });

  it('is taken with text that only looks like one, and with other control characters', () => {
    expect(refusal(() => assertModuleConfigPayload({ pattern: '\\u0000', note: 'tab\there', line: 'a\nb', bell: '\u0007' }))).toBeNull();
    expect(refusal(() => assertModuleConfigPayload({}))).toBeNull();
    expect(refusal(() => assertModuleConfigPayload({ n: 0, flag: false, none: null, list: [], text: 'ünïcödé 😀' }))).toBeNull();
  });

  it('is refused over the size kept, counted in bytes as stored', () => {
    const wrapper = Buffer.byteLength(JSON.stringify({ text: '' }));
    const fits = { text: 'x'.repeat(MODULE_CONFIG_PAYLOAD_MAX_BYTES - wrapper) };
    expect(refusal(() => assertModuleConfigPayload(fits))).toBeNull();
    expect(refusal(() => assertModuleConfigPayload({ text: `${fits.text}x` }))).toBe(413);
    // Two bytes each: half as many characters already pass the size.
    expect(refusal(() => assertModuleConfigPayload({ text: 'é'.repeat(MODULE_CONFIG_PAYLOAD_MAX_BYTES / 2) }))).toBe(413);
  });

  it('is not written, nor a transaction opened, when the store cannot keep it', async () => {
    const actor = { adminId: 1, adminName: 'Admin' };
    await expect(writeModuleConfigRow('example-module', 'default', 'settings.json', { a: '\u0000' }, null, actor))
      .rejects.toMatchObject({ status: 400 });
    await expect(writeModuleConfigRow('example-module', 'default', 'settings.json', { a: 'x'.repeat(MODULE_CONFIG_PAYLOAD_MAX_BYTES) }, null, actor))
      .rejects.toMatchObject({ status: 413 });
    expect(inTransaction).not.toHaveBeenCalled();

    vi.mocked(inTransaction).mockResolvedValue('written' as never);
    await expect(writeModuleConfigRow('example-module', 'default', 'settings.json', { a: 1 }, null, actor)).resolves.toBe('written');
  });

  it('hashes to the same value for the same document', () => {
    expect(moduleConfigSha256({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(moduleConfigSha256({ a: 1 })).toBe(moduleConfigSha256({ a: 1 }));
    expect(moduleConfigSha256({ a: 1 })).not.toBe(moduleConfigSha256({ a: 2 }));
  });
});

describe('what names a module settings row', () => {
  it('turns a slug into its table, and refuses one that is no slug, too long or Robin Admin\'s own', () => {
    expect(moduleConfigStoreTable('example-module')).toBe('example_module_config_store');
    for (const slug of ['', 'Example', 'a_b', '-a', 'a--b', 'a;drop', 'a'.repeat(60), 'robin', 'rspamd']) {
      expect(refusal(() => moduleConfigStoreTable(slug)), slug).toBe(400);
    }
  });

  it('takes plain service IDs and file names only', () => {
    expect(assertModuleConfigOwner('default')).toBe('default');
    expect(assertModuleConfigFile('settings.json')).toBe('settings.json');
    for (const bad of ['', '.hidden', 'has space', 'a/b', '../x', 'a'.repeat(65)]) {
      expect(refusal(() => assertModuleConfigOwner(bad)), bad).toBe(400);
    }
    for (const bad of ['', '.hidden', 'a/b', '..', 'a'.repeat(256)]) {
      expect(refusal(() => assertModuleConfigFile(bad)), bad).toBe(400);
    }
  });

  it('takes a hash, or null for a row that must not exist, as the expected hash', () => {
    expect(parseExpectedSha256(null)).toBeNull();
    expect(parseExpectedSha256('a'.repeat(64))).toBe('a'.repeat(64));
    for (const bad of [undefined, '', 'A'.repeat(64), 'a'.repeat(63), 5, {}]) {
      expect(refusal(() => parseExpectedSha256(bad)), String(bad)).toBe(400);
    }
  });
});
