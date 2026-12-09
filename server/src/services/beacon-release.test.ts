import { describe, expect, it } from 'vitest';
import { beaconReleaseVersion } from './beacon-release.js';

describe('beaconReleaseVersion', () => {
  it('uses a release tag from the environment', () => {
    expect(beaconReleaseVersion({ ROBIN_ADMIN_RELEASE: ' v2.0.0-rc.1 ' }, '1.7.1')).toBe('v2.0.0-rc.1');
  });

  it('falls back to the package version when the release is a commit', () => {
    expect(beaconReleaseVersion({ ROBIN_ADMIN_RELEASE: 'e4c9719b80689ef76d926221d7f54944c1033f5b' }, '1.7.1')).toBe('v1.7.1');
    expect(beaconReleaseVersion({}, '1.7.1')).toBe('v1.7.1');
  });

  it('advertises nothing without a usable version', () => {
    expect(beaconReleaseVersion({ ROBIN_ADMIN_RELEASE: 'dev' }, '')).toBeNull();
    expect(beaconReleaseVersion({}, 'not-a-version')).toBeNull();
  });

  it('reads the server package version by default', () => {
    expect(beaconReleaseVersion({})).toMatch(/^v\d+\.\d+\.\d+/);
  });
});
