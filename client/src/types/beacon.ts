export interface BeaconAuthorization {
  name: string;
  platform: 'windows' | 'darwin' | 'linux';
  arch: 'amd64' | 'arm64';
  appVersion: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}

export interface BeaconDevice {
  id: string;
  adminName: string;
  adminEmail: string;
  name: string;
  platform: string;
  arch: string;
  appVersion: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  addresses: Array<{ network: string; family: 4 | 6; expiresAt: string }>;
}

export interface BeaconDownloadInfo {
  releaseBaseUrl: string;
  serverVersion: string | null;
}
