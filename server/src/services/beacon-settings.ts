export interface BeaconSettings {
  beaconEnabled: boolean;
  beaconLeaseMinutes: number;
  beaconIpv6Prefix: number;
  beaconExpireOnUserDisable: boolean;
  beaconAutoUpdate: boolean;
  beaconUpdateBaseUrl: string;
  /** When Robin Admin sign-ins need approval in Beacon. */
  beaconLoginApproval: 'off' | 'unknown' | 'always';
  /** Refuse sign-ins that need approval when the user has no Beacon to approve them. */
  beaconLoginApprovalRequired: boolean;
}

export const BEACON_DEFAULTS: BeaconSettings = {
  beaconEnabled: true,
  beaconLeaseMinutes: 120,
  beaconIpv6Prefix: 64,
  beaconExpireOnUserDisable: true,
  beaconAutoUpdate: true,
  beaconUpdateBaseUrl: 'https://github.com/transilvlad/robin-admin/releases',
  beaconLoginApproval: 'off',
  beaconLoginApprovalRequired: false,
};

export const BEACON_KEYS = Object.keys(BEACON_DEFAULTS) as Array<keyof BeaconSettings>;

export function validateBeaconSettings(updates: Record<string, unknown>): string | null {
  for (const key of ['beaconEnabled', 'beaconExpireOnUserDisable', 'beaconAutoUpdate', 'beaconLoginApprovalRequired'] as const) {
    if (updates[key] !== undefined && typeof updates[key] !== 'boolean') return `${key} must be a boolean`;
  }
  for (const [key, min, max] of [
    ['beaconLeaseMinutes', 15, 10080],
    ['beaconIpv6Prefix', 64, 128],
  ] as const) {
    const value = updates[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)) {
      return `${key} must be an integer between ${min} and ${max}`;
    }
  }
  if (updates.beaconLoginApproval !== undefined && !['off', 'unknown', 'always'].includes(updates.beaconLoginApproval as string)) {
    return 'beaconLoginApproval must be off, unknown or always';
  }
  if (updates.beaconUpdateBaseUrl !== undefined) {
    if (typeof updates.beaconUpdateBaseUrl !== 'string') return 'beaconUpdateBaseUrl must be an HTTPS URL';
    try {
      const url = new URL(updates.beaconUpdateBaseUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        return 'beaconUpdateBaseUrl must be an HTTPS URL without credentials, query, or fragment';
      }
    } catch {
      return 'beaconUpdateBaseUrl must be an HTTPS URL';
    }
  }
  return null;
}

export function parseBeaconSetting(key: keyof BeaconSettings, value: string): BeaconSettings[keyof BeaconSettings] {
  let parsed: string | number | boolean = value;
  if (typeof BEACON_DEFAULTS[key] === 'boolean') {
    if (value !== 'true' && value !== 'false') throw new Error(`Invalid persisted ${key}`);
    parsed = value === 'true';
  } else if (typeof BEACON_DEFAULTS[key] === 'number') {
    parsed = Number(value);
  }
  const error = validateBeaconSettings({ [key]: parsed });
  if (error) throw new Error(`Invalid persisted Beacon configuration: ${error}`);
  return parsed;
}
