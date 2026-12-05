import { describe, expect, it } from 'vitest';
import { beaconObservedIp, validateBeaconRedirect } from './beacon.js';

describe('Beacon enrollment callback', () => {
  it('accepts only literal loopback callbacks with an explicit port', () => {
    expect(validateBeaconRedirect('http://127.0.0.1:49152/callback')).toBe('http://127.0.0.1:49152/callback');
    expect(validateBeaconRedirect('http://[::1]:49152/callback')).toBe('http://[::1]:49152/callback');
  });

  it.each([
    'https://127.0.0.1:49152/callback', 'http://localhost:49152/callback',
    'http://2130706433:49152/callback', 'http://127.0.0.1:49152/callback?other=1',
    'http://127.0.0.1/callback', 'http://user@127.0.0.1:49152/callback',
    'http://127.0.0.1:65536/callback',
  ])('rejects unsafe callback %s', value => {
    expect(() => validateBeaconRedirect(value)).toThrow();
  });
});

describe('Beacon source address', () => {
  it('normalizes IPv4-mapped and IPv6 addresses', () => {
    expect(beaconObservedIp('::ffff:198.51.100.1')).toEqual({ ip: '198.51.100.1', family: 4 });
    expect(beaconObservedIp('2001:db8::1')).toEqual({ ip: '2001:db8::1', family: 6 });
  });

  it.each(['127.0.0.1', '169.254.1.1', '224.0.0.1', 'fe80::1', '::', 'fe80::1%12'])('rejects %s', ip => {
    expect(() => beaconObservedIp(ip)).toThrow();
  });
});
