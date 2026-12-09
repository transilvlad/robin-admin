import { describe, expect, it } from 'vitest';
import { parseAgentLabels } from './agent-labels.js';
import { grantNetwork, parseGrantInput, parseSshGateState } from './ssh-access.js';

const hour = () => new Date(Date.now() + 3_600_000).toISOString();

describe('parseAgentLabels', () => {
  it('accepts short key/value strings', () => {
    expect(parseAgentLabels({ env: 'staging', 'example.com/role': 'mail-1' })).toEqual({ env: 'staging', 'example.com/role': 'mail-1' });
    expect(parseAgentLabels(undefined)).toEqual({});
  });

  it('rejects other shapes', () => {
    expect(() => parseAgentLabels(['env'])).toThrow(/object/);
    expect(() => parseAgentLabels({ Env: 'x' })).toThrow(/label key/);
    expect(() => parseAgentLabels({ env: 1 })).toThrow(/value/);
    expect(() => parseAgentLabels({ env: 'a b' })).toThrow(/value/);
    expect(() => parseAgentLabels(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v'])))).toThrow(/At most/);
  });
});

describe('parseGrantInput', () => {
  it('takes a user grant with optional expiry', () => {
    expect(parseGrantInput({ adminId: 3, hostLabels: { env: 'staging' }, reason: ' On call ' }))
      .toEqual({ adminId: 3, networks: [], agentId: null, hostLabels: { env: 'staging' }, reason: 'On call', expiresAt: null });
  });

  it('normalizes networks and requires their expiry', () => {
    const grant = parseGrantInput({ networks: ['192.0.2.7', '192.0.2.7/32', '2001:db8::/48'], agentId: 'a1', expiresAt: hour() });
    expect(grant.networks).toEqual(['192.0.2.7/32', '2001:db8::/48']);
    expect(() => parseGrantInput({ networks: ['192.0.2.7'] })).toThrow(/expiry is required/);
    expect(() => parseGrantInput({ networks: ['192.0.2.7'], expiresAt: new Date(Date.now() - 1000).toISOString() })).toThrow(/future/);
  });

  it('rejects ambiguous or invalid grants', () => {
    expect(() => parseGrantInput({})).toThrow(/either a user or networks/);
    expect(() => parseGrantInput({ adminId: 1, networks: ['192.0.2.1'], expiresAt: hour() })).toThrow(/either a user or networks/);
    expect(() => parseGrantInput({ networks: ['fe80::1%eth0'], expiresAt: hour() })).toThrow(/Scoped/);
    expect(() => parseGrantInput({ adminId: 1, agentId: 'a1', hostLabels: { env: 'x' } })).toThrow(/not both/);
    expect(() => parseGrantInput({ adminId: 0 })).toThrow(/Invalid user/);
  });
});

describe('parseSshGateState', () => {
  const now = new Date('2026-12-09T12:00:00Z');

  it('keeps a well-formed report', () => {
    expect(parseSshGateState({
      enabled: true, mode: 'enforcing', ports: [22], breakGlass: ['192.0.2.1', '2001:db8::/32'], entries: 3,
      appliedEtag: `"${'a'.repeat(64)}"`, error: '',
    }, now)).toEqual({
      enabled: true, mode: 'enforcing', ports: [22], breakGlass: ['192.0.2.1/32', '2001:db8::/32'], entries: 3,
      appliedEtag: `"${'a'.repeat(64)}"`, error: null, reportedAt: '2026-12-09T12:00:00.000Z',
    });
  });

  it('drops malformed reports instead of failing the heartbeat', () => {
    expect(parseSshGateState(undefined)).toBeNull();
    expect(parseSshGateState({ enabled: true, mode: 'sometimes' })).toBeNull();
    expect(parseSshGateState({ enabled: true, mode: 'enforcing', ports: [0] })).toBeNull();
    expect(parseSshGateState({ enabled: true, mode: 'enforcing', breakGlass: ['not-a-network'] })).toBeNull();
  });

  it('sanitizes the error text', () => {
    expect(parseSshGateState({ enabled: true, mode: 'open_error', error: 'nft\nfailed' }, now)?.error).toBe('nft failed');
  });
});

describe('grantNetwork', () => {
  it('normalizes addresses and IPv4-mapped networks the way the agent enforces them', () => {
    expect(grantNetwork(' 192.0.2.7 ')).toBe('192.0.2.7/32');
    expect(grantNetwork('2001:db8::/48')).toBe('2001:db8::/48');
    expect(grantNetwork('::ffff:192.0.2.0/120')).toBe('192.0.2.0/24');
    expect(grantNetwork('::ffff:192.0.2.7')).toBe('192.0.2.7/32');
  });

  it('refuses networks the agent would reject or the database would not store', () => {
    expect(grantNetwork('0.0.0.0/0')).toBe('0.0.0.0/0');
    expect(grantNetwork('::/0')).toBe('::/0');
    expect(() => grantNetwork('::ffff:0.0.0.0/90')).toThrow(/at least \/96/);
    expect(() => grantNetwork('10.0.0.5/8')).toThrow(/use 10\.0\.0\.0\/8/);
    expect(() => grantNetwork('fe80::1%eth0')).toThrow(/Scoped/);
    expect(() => grantNetwork('nope')).toThrow(/IP address or CIDR/);
  });
});

