import { it as test } from 'vitest';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { SignJWT, exportJWK } from 'jose';
import {
  createIdentityVerifier, createMemoryReplayStore, createPostgresReplayStore, bodyDigest, identityHeadersDigest, IDENTITY_TYPE,
  ISSUED_AT_CLOCK_SKEW_MS, ReplayStoreUnavailableError, replayTableStatements, type ReplayStore,
} from './module-identity-protocol.js';

const pair = generateKeyPairSync('ed25519');
const trust = JSON.stringify({ issuer: 'urn:robin-admin:test', keys: [{ ...await exportJWK(pair.publicKey), kid: 'test', alg: 'EdDSA' }] });
const body = Buffer.from('{"a":1}');
async function token(changes: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = pair.privateKey) {
  const issuedAtMs = Date.now();
  const iat = Math.floor(issuedAtMs / 1000);
  return new SignJWT({
    sub: 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4', principal: 'admin', adminId: 7,
    role: 'admin', name: 'Admin', email: 'admin@example.test', iss: 'urn:robin-admin:test',
    aud: 'example', iat, exp: iat + 30, jti: randomUUID(), issuedAtMs,
    method: 'POST', target: '/import?a=1', digest: bodyDigest(body), headersDigest: identityHeadersDigest(), ...changes,
  }).setProtectedHeader({ alg: 'EdDSA', typ: IDENTITY_TYPE, kid: 'test', ...header }).sign(key);
}
test('verified claims are authoritative and assertions are single use', async () => {
  const verify = createIdentityVerifier(trust, 'example', 0);
  const assertion = await token();
  const identity = await verify(assertion, 'POST', '/import?a=1', body);
  assert.equal(identity.uid, 'aee695ef-d8d7-4e15-a27e-e47e9b2b0ce4');
  assert.equal(identity.role, 'admin');
  await assert.rejects(verify(assertion, 'POST', '/import?a=1', body), /replay/);
});
for (const [label, changes] of Object.entries({
  audience: { aud: 'another-module' }, audienceArray: { aud: ['example', 'another-module'] }, issuer: { iss: 'another-host' },
  expired: { exp: 1 }, lifetime: { exp: Math.floor(Date.now() / 1000) + 120 },
  uid: { sub: '7' }, role: { role: 'superuser' }, method: { method: 'DELETE' },
  target: { target: '/another' }, digest: { digest: bodyDigest(Buffer.from('other')) },
  future: { issuedAtMs: Date.now() + 60000 }, missingNonce: { jti: '' }, headerBinding: { headersDigest: 'changed' },
})) test(`rejects invalid ${label}`, async () => {
  await assert.rejects(createIdentityVerifier(trust, 'example', 0)(await token(changes), 'POST', '/import?a=1', body));
});
test('accepts an issue time slightly ahead of this clock, once, but no late use', async () => {
  const issued = (offsetMs: number, lifetime = 30) => {
    const issuedAtMs = Date.now() + offsetMs;
    const iat = Math.floor(issuedAtMs / 1000);
    return token({ issuedAtMs, iat, exp: iat + lifetime });
  };
  const verify = createIdentityVerifier(trust, 'example', 0);
  const ahead = await issued(ISSUED_AT_CLOCK_SKEW_MS - 1000);
  assert.equal((await verify(ahead, 'POST', '/import?a=1', body)).role, 'admin');
  await assert.rejects(verify(ahead, 'POST', '/import?a=1', body), /replay/);
  await assert.rejects(verify(await issued(ISSUED_AT_CLOCK_SKEW_MS + 5000), 'POST', '/import?a=1', body), /binding/);
  await assert.rejects(verify(await issued(-3000, 1), 'POST', '/import?a=1', body), /exp/);
});
test('rejects another key, unknown kid, wrong token type and unsigned input', async () => {
  const verify = createIdentityVerifier(trust, 'example', 0);
  await assert.rejects(verify(await token({}, {}, generateKeyPairSync('ed25519').privateKey), 'POST', '/import?a=1', body));
  await assert.rejects(verify(await token({}, { kid: 'unknown' }), 'POST', '/import?a=1', body));
  await assert.rejects(verify(await token({}, { typ: 'JWT' }), 'POST', '/import?a=1', body));
  await assert.rejects(verify('unsigned', 'POST', '/import?a=1', body));
});
test('restart rejects previously minted assertions', async () => {
  const assertion = await token();
  await assert.rejects(createIdentityVerifier(trust, 'example', Date.now() + 1)(assertion, 'POST', '/import?a=1', body));
});
test('API keys have independent identities without administrator UUIDs', async () => {
  const identity = await createIdentityVerifier(trust, 'example', 0)(await token({ principal: 'api-key', sub: 'api-key:3', adminId: 0 }), 'POST', '/import?a=1', body);
  assert.equal(identity.uid, undefined); assert.equal(identity.principal, 'api-key');
});
test('rejects private key material in a trust document', () => {
  assert.throws(() => createIdentityVerifier(JSON.stringify({ issuer: 'host', keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'key', x: 'x', d: 'secret' }] }), 'example'));
});
test('the memory store drops expired IDs and refuses new ones when full', async () => {
  const store = createMemoryReplayStore(2);
  const now = Date.now();
  assert.equal(await store.consume('a', now - 1), true);
  assert.equal(await store.consume('b', now + 30000), true);
  // 'a' has expired, so it no longer takes room.
  assert.equal(await store.consume('c', now + 30000), true);
  assert.equal(await store.consume('d', now + 30000), false);
  assert.equal(await store.consume('b', now + 30000), false);
});
test('the memory store takes no assertion that a run before the restart could have taken', async () => {
  const now = Date.now();
  const iat = Math.floor(now / 1000);
  const assertion = await token({ issuedAtMs: now, iat, exp: iat + 30 });
  const verify = (startedAt: number) => createIdentityVerifier(trust, 'example', startedAt)(assertion, 'POST', '/import?a=1', body);
  // Issued by a clock up to 5 seconds ahead, it may have been used before this start.
  await assert.rejects(verify(now - 1));
  await assert.rejects(verify(now - 5_000));
  assert.equal((await verify(now - 5_001)).adminId, 7);
});
test('replicas sharing a durable store accept an assertion once between them, even one minted before they started', async () => {
  const seen = new Set<string>();
  const shared: ReplayStore = { durable: true, consume: async (jti) => !seen.has(jti) && Boolean(seen.add(jti)) };
  const assertion = await token();
  const later = Date.now() + 1;
  const first = createIdentityVerifier(trust, 'example', later, shared);
  const second = createIdentityVerifier(trust, 'example', later, shared);
  assert.equal((await first(assertion, 'POST', '/import?a=1', body)).role, 'admin');
  await assert.rejects(second(assertion, 'POST', '/import?a=1', body), /replay/);
});
test('the PostgreSQL store inserts each ID once and reports an unreachable database', async () => {
  const statements: string[] = [];
  const inserted = new Set<string>();
  let down = false;
  const store = createPostgresReplayStore(async (text, params) => {
    statements.push(text);
    if (down) throw new Error('connect ECONNREFUSED');
    if (text.startsWith('DELETE')) return { rowCount: 0 };
    const fresh = !inserted.has(String(params[0]));
    inserted.add(String(params[0]));
    return { rowCount: fresh ? 1 : 0 };
  }, 'module_identity_replay');
  assert.equal(store.durable, true);
  assert.equal(await store.consume('one', Date.now() + 30000), true);
  assert.equal(await store.consume('one', Date.now() + 30000), false);
  // Expired rows are deleted at most once a minute, not on every request.
  assert.equal(statements.filter(text => text.startsWith('DELETE')).length, 1);
  down = true;
  await assert.rejects(store.consume('two', Date.now() + 30000), ReplayStoreUnavailableError);
  const verify = createIdentityVerifier(trust, 'example', 0, store);
  await assert.rejects(verify(await token(), 'POST', '/import?a=1', body), ReplayStoreUnavailableError);
});
test('the PostgreSQL store deletes IDs by the clock expiry is checked against, once a minute', async () => {
  const deletions: unknown[][] = [];
  const store = createPostgresReplayStore(async (text, params) => {
    if (text.startsWith('DELETE')) {
      deletions.push(params);
      throw new Error('canceling statement due to statement timeout');
    }
    return { rowCount: 1 };
  });
  const before = Date.now();
  await store.consume('one', before + 30000);
  const cutoff = Number(deletions[0][0]);
  assert.ok(cutoff >= before - 60000 && cutoff <= Date.now() - 60000, 'IDs expired over a minute ago by the host clock');
  await new Promise(resolve => setImmediate(resolve));
  await store.consume('two', before + 30000);
  assert.equal(deletions.length, 1, 'A failed deletion is not tried again with every request');
});
test('the PostgreSQL store refuses a table name it cannot quote', () => {
  const query = async () => ({ rowCount: 1 });
  assert.throws(() => createPostgresReplayStore(query, 'replay; DROP TABLE users'), /replay table name/);
  assert.throws(() => replayTableStatements('a.b.c'), /replay table name/);
  assert.equal(replayTableStatements('robin_tools_module.module_identity_replay').length, 2);
});
