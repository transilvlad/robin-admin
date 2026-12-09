export interface SshAccessGrant {
  id: string;
  adminId: number | null;
  adminName: string | null;
  adminEmail: string | null;
  network: string | null;
  ownerAdminId: number | null;
  ownerName: string | null;
  agentId: string | null;
  agentName: string | null;
  hostLabels: Record<string, string>;
  reason: string;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface SshAccessGrantInput {
  adminId?: number;
  networks?: string[];
  agentId?: string;
  hostLabels?: Record<string, string>;
  reason?: string;
  expiresAt?: string | null;
}

export interface SshAccessEntry {
  kind: 'grant' | 'self' | 'beacon';
  grantId: string | null;
  network: string;
  expiresAt: string;
  adminId: number | null;
  adminName: string | null;
  deviceName: string | null;
  reason: string;
}

export type SshGateMode = 'enforcing' | 'open_outage' | 'open_error' | 'disabled' | 'unavailable';

export interface SshGateState {
  enabled: boolean;
  mode: SshGateMode;
  ports: number[];
  breakGlass: string[];
  entries: number;
  appliedEtag: string | null;
  error: string | null;
  reportedAt: string;
}

export interface SshRefusedLogin {
  sourceIp: string;
  logins: number;
  lastSeenAt: string;
  users: string[];
}

export interface SshAccessHost {
  gate: SshGateState | null;
  entries: SshAccessEntry[];
  refusedLogins: SshRefusedLogin[];
}

export interface MySshAccess {
  grants: SshAccessGrant[];
  ownAddresses: SshAccessGrant[];
  currentAddress: string | null;
}
