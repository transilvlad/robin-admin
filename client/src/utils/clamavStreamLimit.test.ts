import { describe, expect, it } from 'vitest';
import { clamavSizeBytes, largestMessageSizeLimit, streamLimitTooSmall, withOverride } from './clamavStreamLimit';

describe('clamavStreamLimit', () => {
  it('reads clamd.conf sizes in binary units', () => {
    expect(clamavSizeBytes('25M')).toBe(25 * 1024 * 1024);
    expect(clamavSizeBytes('512k')).toBe(512 * 1024);
    expect(clamavSizeBytes('1G')).toBe(1024 ** 3);
    expect(clamavSizeBytes('1000')).toBe(1000);
    expect(clamavSizeBytes('lots')).toBeNull();
    // clamd refuses these, so they are no size.
    for (const refused of ['25MB', '25 M', '1.5M', 'M']) expect(clamavSizeBytes(refused)).toBeNull();
  });

  it('takes the largest limit of any listener, each falling back to Robin\'s default', () => {
    expect(largestMessageSizeLimit({
      smtpConfig: { messageSizeLimit: 20971520, emailSizeLimit: 1 },
      submissionConfig: { emailSizeLimit: 31457280 },
      // Read by no listener.
      emailSizeLimit: 99999999999,
      otherConfig: { messageSizeLimit: 99999999999 },
    })).toBe(31457280);
    expect(largestMessageSizeLimit({ smtpConfig: { messageSizeLimit: 1048576 } })).toBe(10242400);
    expect(largestMessageSizeLimit(null)).toBe(10242400);
    // Robin reads a string of digits as the number.
    expect(largestMessageSizeLimit({ secureConfig: { messageSizeLimit: '52428800' } })).toBe(52428800);
    expect(largestMessageSizeLimit({ secureConfig: { messageSizeLimit: '50M' } })).toBe(10242400);
  });

  it('merges a server\'s override as Robin does', () => {
    const base = { smtpConfig: { port: 25, messageSizeLimit: 20971520 }, secureConfig: { port: 465 }, relays: ['a'] };
    expect(withOverride(base, { smtpConfig: { port: 2525 }, secureConfig: { messageSizeLimit: 31457280 }, relays: ['b'], unknown: 1 }))
      .toEqual({ smtpConfig: { port: 2525, messageSizeLimit: 20971520 }, secureConfig: { port: 465 }, relays: ['b'] });
    expect(withOverride(base, null)).toBe(base);
  });

  it('flags a stream limit with no room for the headers Robin adds', () => {
    expect(streamLimitTooSmall('20M', 20971520)).toBe(true);
    expect(streamLimitTooSmall('25M', 20971520)).toBe(false);
    expect(streamLimitTooSmall('not a size', 20971520)).toBe(false);
  });
});
