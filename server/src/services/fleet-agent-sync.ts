import { createHash } from 'crypto';
import {
  getFleetServiceSyncStatus,
  listClamavConfigStoreEntriesForService,
  listDovecotConfigStoreEntriesForService,
  listPostfixConfigStoreEntriesForService,
  listRobinConfigStoreEntriesForService,
  listRspamdConfigStoreEntriesForService,
  type FleetServiceApplyStatus,
  type FleetServiceSyncStatus,
  type ManagedConfigStoreEntry,
} from '../db/queries/fleet-agent-sync.js';
import {
  getEnabledFleetServices,
  getFleetServiceById,
  getFleetServiceSoftwareVersion,
  type FleetService,
} from '../db/queries/fleet-services.js';
import {
  CLAMD_CONF_FILE,
  CLAMD_VALUES_FILE,
  FRESHCLAM_CONF_FILE,
  FRESHCLAM_VALUES_FILE,
  clamdConfigFromLayers,
  freshclamConfigFromLayers,
  renderClamdConfig,
  renderFreshclamConfig,
} from './clamav.js';
import {
  MANAGED_CONF_FILE as DOVECOT_MANAGED_CONF_FILE,
  MANAGED_VALUES_FILE as DOVECOT_MANAGED_VALUES_FILE,
  dovecotConfigVersionOf,
  normalizeDovecotConfig,
  renderDovecotConfig,
} from './dovecot.js';
import { deepMerge, isRecord } from '../db/queries/config-layering.js';
import { listActiveDkimSigningKeys, listDeliveredDkimSigningKeys } from '../db/queries/rspamd.js';
import { decryptStoredSecret } from '../db/queries/secret-crypto.js';
import { DKIM_KEY_READER_EVIDENCE_DAYS, dkimKeyReaderUsedRecently } from '../db/queries/security.js';
import {
  DKIM_SIGNING_FILE,
  dkimKeyFileName,
  isDeliverableKeyName,
  renderDkimDomainBlock,
  type DeliveredDkimKey,
} from './rspamd-dkim-delivery.js';
import { logger } from '../logger.js';
import { commandAgentFor } from './agent-commands.js';
import type { FleetServiceType } from './service-types.js';

export type ManagedConfigPayloadKind = 'json' | 'text';
export type ManagedConfigSource = 'default' | 'override' | 'merged' | 'service';

export interface ManagedServiceConfigManifestFile {
  fileName: string;
  payloadKind: ManagedConfigPayloadKind;
  source: ManagedConfigSource;
  sha256: string;
  etag: string;
  updatedAt: string;
}

export interface ManagedServiceConfigManifest {
  serviceId: string;
  serviceType: FleetService['serviceType'];
  enabled: boolean;
  sha256: string;
  etag: string;
  generatedAt: string;
  /** Force-sync marker (from "Sync now"); when it changes the agent re-applies. */
  syncRequestedAt: string | null;
  files: ManagedServiceConfigManifestFile[];
  syncStatus: FleetServiceSyncStatus | null;
}

export interface ManagedServiceConfigFile extends ManagedServiceConfigManifestFile {
  serviceId: string;
  serviceType: FleetService['serviceType'];
  payload: Record<string, unknown> | string;
}

export interface FleetAgentStatusReport {
  manifestSha256?: string | null;
  manifestEtag?: string | null;
  manifestFileCount?: number | null;
  applyStartedAt?: Date | null;
  applyFinishedAt?: Date | null;
  applyStatus?: FleetServiceApplyStatus;
  applyError?: string | null;
  appliedSha256?: string | null;
  appliedFileCount?: number | null;
  agentVersion?: string | null;
  metadata?: Record<string, unknown>;
}

interface ResolvedManagedConfigEntry extends ManagedServiceConfigManifestFile {
  serviceId: string;
  serviceType: FleetService['serviceType'];
  payload: Record<string, unknown> | string;
}

interface ManagedServiceSnapshot {
  service: FleetService;
  files: ResolvedManagedConfigEntry[];
  syncStatus: FleetServiceSyncStatus | null;
}

function hashString(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashJson(value: unknown): string {
  return hashString(JSON.stringify(value ?? {}));
}

export function toStrongEtag(sha256: string): string {
  return `"${sha256}"`;
}

export function etagMatches(
  headerValue: string | string[] | undefined,
  etag: string
): boolean {
  if (!headerValue) {
    return false;
  }

  const source = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const normalizedTarget = normalizeEtag(etag);

  return source
    .split(',')
    .map((value) => normalizeEtag(value))
    .some((value) => value === '*' || value === normalizedTarget);
}

function normalizeEtag(value: string): string {
  return value.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
}

function normalizeObjectPayload(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function toIso(updatedEpoch: number): string {
  return new Date(updatedEpoch * 1000).toISOString();
}

function maybeResolveTextPayload(fileName: string, payload: unknown): string | null {
  if (typeof payload === 'string') {
    return payload;
  }

  // A `{ content: "..." }` wrapper is an explicitly rendered config file (e.g.
  // dovecot's conf.d include, postfix's main.cf + check maps). Serve it as text.
  // `.json` payloads are managed-values metadata and stay JSON.
  if (!isRecord(payload) || typeof payload.content !== 'string' || /\.json$/i.test(fileName)) {
    return null;
  }

  return payload.content;
}

function toResolvedFile(
  service: FleetService,
  fileName: string,
  payload: Record<string, unknown> | string,
  payloadKind: ManagedConfigPayloadKind,
  source: ManagedConfigSource,
  updatedEpoch: number
): ResolvedManagedConfigEntry {
  const sha256 = payloadKind === 'text'
    ? hashString(payload as string)
    : hashJson(payload);

  return {
    serviceId: service.serviceId,
    serviceType: service.serviceType,
    fileName,
    payload,
    payloadKind,
    source,
    sha256,
    etag: toStrongEtag(sha256),
    updatedAt: toIso(updatedEpoch),
  };
}

/** A file's rows: the 'default' scope's, the base, and the service's own, its override. */
interface ConfigLayers {
  base?: ManagedConfigStoreEntry;
  override?: ManagedConfigStoreEntry;
}

/** Each file's layers, from rows scoped to ('default' OR this serviceId). */
function groupLayers(service: FleetService, rows: ManagedConfigStoreEntry[]): Map<string, ConfigLayers> {
  const grouped = new Map<string, ConfigLayers>();
  for (const row of rows) {
    const entry = grouped.get(row.fileName) ?? {};
    if (row.ownerId === 'default') {
      entry.base = row;
    } else if (row.ownerId === service.serviceId) {
      entry.override = row;
    }
    grouped.set(row.fileName, entry);
  }
  return grouped;
}

/** A file served from its layers, with how it resolved and when it last changed. */
function toLayeredFile(
  service: FleetService,
  fileName: string,
  layers: ConfigLayers,
  payload: Record<string, unknown> | string,
  payloadKind: ManagedConfigPayloadKind
): ResolvedManagedConfigEntry {
  const source: ManagedConfigSource = layers.base && layers.override ? 'merged' : layers.override ? 'override' : 'default';
  const updatedEpoch = Math.max(layers.base?.updatedEpoch ?? 0, layers.override?.updatedEpoch ?? 0);
  return toResolvedFile(service, fileName, payload, payloadKind, source, updatedEpoch);
}

/** A file with its text replaced, and its hash and ETag with it. */
function withText(file: ResolvedManagedConfigEntry, content: string): ResolvedManagedConfigEntry {
  const sha256 = hashString(content);
  return { ...file, payload: content, sha256, etag: toStrongEtag(sha256) };
}

// Generic override layering for every service type. Rows come from the store
// scoped to ('default' OR this serviceId); the 'default' row is the base and the
// serviceId row is the per-service override. JSON payloads deep-merge; text
// config files (.conf/.inc/...) can't be line-merged, so an override file
// replaces the default file wholesale. `source` records how each file resolved
// (default | override | merged) so it can be surfaced for auditing.
function resolveLayeredEntries(
  service: FleetService,
  rows: ManagedConfigStoreEntry[]
): ResolvedManagedConfigEntry[] {
  return Array.from(groupLayers(service, rows).entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([fileName, layers]) => {
      const sample = layers.override ?? layers.base;
      const sampleText = sample ? maybeResolveTextPayload(fileName, sample.payloadJson) : null;
      if (sampleText !== null) {
        return toLayeredFile(service, fileName, layers, sampleText, 'text');
      }
      const payload = deepMerge(normalizeObjectPayload(layers.base?.payloadJson), normalizeObjectPayload(layers.override?.payloadJson));
      return toLayeredFile(service, fileName, layers, payload, 'json');
    });
}

// The Dovecot include is rendered when the config is saved, for the version
// known then (or inherited from the shared base). Once the agent has reported
// the host's actual version, serve it rendered for that one: 2.4 rejects the
// whole include over a single 2.3-only setting, and vice versa.
async function renderForReportedDovecotVersion(
  service: FleetService,
  files: ResolvedManagedConfigEntry[]
): Promise<ResolvedManagedConfigEntry[]> {
  const index = files.findIndex((file) => file.fileName === DOVECOT_MANAGED_CONF_FILE && file.payloadKind === 'text');
  const values = files.find((file) => file.fileName === DOVECOT_MANAGED_VALUES_FILE && file.payloadKind === 'json');
  if (index < 0 || !values) return files;
  const detected = dovecotConfigVersionOf(await getFleetServiceSoftwareVersion(service.serviceId));
  if (!detected) return files;
  const content = renderDovecotConfig({ ...normalizeDovecotConfig(values.payload), dovecotVersion: detected });
  if (content === files[index].payload) return files;
  const next = [...files];
  next[index] = withText(files[index], content);
  return next;
}

// clamd.conf and freshclam.conf are rendered from the saved values, read layer
// by layer as the ClamAV Config page reads them. The rendered files an older
// release saved beside them are not served: they can hold an option clamd or
// freshclam refuses to start with.
function renderClamavFromValues(
  service: FleetService,
  rows: ManagedConfigStoreEntry[],
  files: ResolvedManagedConfigEntry[]
): ResolvedManagedConfigEntry[] {
  const layered = groupLayers(service, rows);
  const renderers: [string, string, (base: Record<string, unknown>, override: Record<string, unknown>) => string][] = [
    [CLAMD_CONF_FILE, CLAMD_VALUES_FILE, (base, override) => renderClamdConfig(clamdConfigFromLayers(base, override))],
    [FRESHCLAM_CONF_FILE, FRESHCLAM_VALUES_FILE, (base, override) => renderFreshclamConfig(freshclamConfigFromLayers(base, override))],
  ];
  let next = files;
  for (const [confFile, valuesFile, render] of renderers) {
    const values = layered.get(valuesFile);
    if (!values) continue;
    const content = render(normalizeObjectPayload(values.base?.payloadJson), normalizeObjectPayload(values.override?.payloadJson));
    next = [...next.filter((file) => file.fileName !== confFile), toLayeredFile(service, confFile, values, content, 'text')]
      .sort((left, right) => left.fileName.localeCompare(right.fileName));
  }
  return next;
}

// dkim_signing.conf is stored without the per-domain selectors, which change
// with every key rotation. They are added here along with the key files, so a
// rotation reaches rspamd on the next sync. A staged key's file goes out too, not
// named in the file, so rspamd has it before it is promoted. A service whose
// DKIM file isn't managed gets no keys.
async function withDkimSigningKeys(
  service: FleetService,
  files: ResolvedManagedConfigEntry[]
): Promise<ResolvedManagedConfigEntry[]> {
  const index = files.findIndex((file) => file.fileName === DKIM_SIGNING_FILE && file.payloadKind === 'text');
  if (index < 0) return files;

  const delivered: DeliveredDkimKey[] = [];
  const keyFiles: ResolvedManagedConfigEntry[] = [];
  const updatedEpoch = Math.floor(Date.parse(files[index].updatedAt) / 1000);
  for (const key of await listActiveDkimSigningKeys()) {
    let pem: string;
    try {
      pem = decryptStoredSecret(key.privateKeyEnc);
    } catch (error) {
      logger.error('DKIM key could not be decrypted; the domain is not signed', {
        domain: key.domain,
        selector: key.selector,
        error: (error as Error).message,
      });
      continue;
    }
    delivered.push(key);
    keyFiles.push(toResolvedFile(service, dkimKeyFileName(key), pem, 'text', 'service', updatedEpoch));
  }
  for (const key of await listDeliveredDkimSigningKeys()) {
    if (key.state !== 'staged' || !isDeliverableKeyName(key.domain, key.selector)) continue;
    try {
      const pem = decryptStoredSecret(key.privateKeyEnc);
      keyFiles.push(toResolvedFile(service, dkimKeyFileName(key), pem, 'text', 'service', Math.floor(key.createdAt.getTime() / 1000)));
    } catch (error) {
      logger.error('Staged DKIM key could not be decrypted; it is not delivered to rspamd', {
        domain: key.domain,
        selector: key.selector,
        error: (error as Error).message,
      });
    }
  }
  if (delivered.length === 0) return [...files, ...keyFiles];

  const content = `${files[index].payload as string}${renderDkimDomainBlock(delivered)}`;
  const next = [...files];
  next[index] = withText(files[index], content);
  return [...next, ...keyFiles];
}

// Robin's signing settings live in its rspamd.json5 (dkimSigning).
const ROBIN_RSPAMD_FILE = 'rspamd.json5';

/** A Robin service's DKIM signing settings, when its resolved config has signing on. */
function robinDkimSigning(files: ResolvedManagedConfigEntry[]): Record<string, unknown> | null {
  const rspamd = files.find((file) => file.fileName === ROBIN_RSPAMD_FILE && file.payloadKind === 'json');
  const signing = rspamd && isRecord(rspamd.payload) ? rspamd.payload.dkimSigning : undefined;
  return isRecord(signing) && signing.enabled === true ? signing : null;
}

// Robin signs with the key file its keyPath names, for the d= domain and
// selector its lookup returns. Every key it may be asked for goes out: the
// active one, a staged one (so the file is there before it is promoted), and
// retired ones until their purge time. A Robin without signing gets none.
async function withRobinDkimKeys(
  service: FleetService,
  files: ResolvedManagedConfigEntry[]
): Promise<ResolvedManagedConfigEntry[]> {
  if (!robinDkimSigning(files)) return files;

  const keyFiles: ResolvedManagedConfigEntry[] = [];
  const names = new Set(files.map((file) => file.fileName));
  // Active keys first, so a name two domains share goes to the one signing.
  const order = { active: 0, staged: 1, retired: 2 } as const;
  const keys = [...await listDeliveredDkimSigningKeys()].sort((left, right) => order[left.state] - order[right.state]);
  for (const key of keys) {
    if (!isDeliverableKeyName(key.signDomain, key.selector)) {
      logger.warn('DKIM key not delivered to Robin: its domain or selector is not a plain file name', {
        domain: key.domain,
        selector: key.selector,
      });
      continue;
    }
    const fileName = dkimKeyFileName({ domain: key.signDomain.toLowerCase(), selector: key.selector });
    if (names.has(fileName)) {
      logger.warn('DKIM key not delivered to Robin: another domain signs with the same d= domain and selector', {
        domain: key.domain,
        selector: key.selector,
      });
      continue;
    }
    let pem: string;
    try {
      pem = decryptStoredSecret(key.privateKeyEnc);
    } catch (error) {
      logger.error('DKIM key could not be decrypted; it is not delivered to Robin', {
        domain: key.domain,
        selector: key.selector,
        error: (error as Error).message,
      });
      continue;
    }
    names.add(fileName);
    keyFiles.push(toResolvedFile(service, fileName, pem, 'text', 'service', Math.floor(key.createdAt.getTime() / 1000)));
  }
  return keyFiles.length > 0 ? [...files, ...keyFiles] : files;
}

// The config files an agent places for a service. The database types apply
// their settings over their own protocol from robin-admin, so they have none.
function listConfigFileEntries(serviceType: FleetServiceType, serviceId: string): Promise<ManagedConfigStoreEntry[]> {
  switch (serviceType) {
    case 'robin': return listRobinConfigStoreEntriesForService(serviceId);
    case 'rspamd': return listRspamdConfigStoreEntriesForService(serviceId);
    case 'dovecot': return listDovecotConfigStoreEntriesForService(serviceId);
    case 'postfix': return listPostfixConfigStoreEntriesForService(serviceId);
    case 'clamav': return listClamavConfigStoreEntriesForService(serviceId);
    case 'cyrus':
    case 'redis':
    case 'postgres':
    case 'mariadb': return Promise.resolve([]);
  }
}

async function loadManagedServiceSnapshot(serviceId: string): Promise<ManagedServiceSnapshot | null> {
  const service = await getFleetServiceById(serviceId);
  if (!service) {
    return null;
  }

  const [rows, syncStatus] = await Promise.all([
    listConfigFileEntries(service.serviceType, serviceId),
    getFleetServiceSyncStatus(serviceId),
  ]);

  const resolved = resolveLayeredEntries(service, rows);
  const files = service.serviceType === 'dovecot'
    ? await renderForReportedDovecotVersion(service, resolved)
    : service.serviceType === 'rspamd'
      ? await withDkimSigningKeys(service, resolved)
      : service.serviceType === 'clamav'
        ? renderClamavFromValues(service, rows, resolved)
        : service.serviceType === 'robin'
          ? await withRobinDkimKeys(service, resolved)
          : resolved;

  return {
    service,
    files,
    syncStatus,
  };
}

export async function buildManagedServiceManifest(
  serviceId: string
): Promise<ManagedServiceConfigManifest | null> {
  const snapshot = await loadManagedServiceSnapshot(serviceId);
  return snapshot ? manifestOf(snapshot) : null;
}

function manifestOf(snapshot: ManagedServiceSnapshot): ManagedServiceConfigManifest {
  const files = snapshot.files.map((file) => ({
    fileName: file.fileName,
    payloadKind: file.payloadKind,
    source: file.source,
    sha256: file.sha256,
    etag: file.etag,
    updatedAt: file.updatedAt,
  }));

  const syncRequestedAt = snapshot.syncStatus?.syncRequestedAt
    ? snapshot.syncStatus.syncRequestedAt.toISOString()
    : null;

  const sha256 = hashJson({
    serviceId: snapshot.service.serviceId,
    serviceType: snapshot.service.serviceType,
    enabled: snapshot.service.enabled,
    // Folding the force-sync marker into the hash makes "Sync now" change the
    // manifest sha, so the agent re-pulls and re-applies unchanged config.
    forceToken: syncRequestedAt,
    files: files.map(({ fileName, payloadKind, source, sha256: fileSha256, updatedAt }) => ({
      fileName,
      payloadKind,
      source,
      sha256: fileSha256,
      updatedAt,
    })),
  });

  return {
    serviceId: snapshot.service.serviceId,
    serviceType: snapshot.service.serviceType,
    enabled: snapshot.service.enabled,
    sha256,
    etag: toStrongEtag(sha256),
    generatedAt: new Date().toISOString(),
    syncRequestedAt,
    files,
    syncStatus: snapshot.syncStatus,
  };
}

export async function getManagedServiceConfigFile(
  serviceId: string,
  fileName: string
): Promise<ManagedServiceConfigFile | null> {
  const snapshot = await loadManagedServiceSnapshot(serviceId);
  if (!snapshot) {
    return null;
  }

  const file = snapshot.files.find((entry) => entry.fileName === fileName);
  return file ?? null;
}

// An agent in apply-only mode stages files under its managed root and leaves
// the service alone: files staged there are not where Robin reads them.
function appliedOnlyAsStaging(status: FleetServiceSyncStatus): boolean {
  const message = status.metadataJson?.message;
  return status.metadataJson?.stagedOnly === true
    || (typeof message === 'string' && message.includes('reload skipped: apply-only'));
}

export interface DkimKeyDelivery {
  /**
   * agent: some signer, a Robin or an Rspamd, needs the key's file placed, and
   * each such signer must have it. direct: none does; Robin reads the active
   * key from Robin Admin's signing-key API, so the key is there as soon as it
   * is stored.
   */
  mode: 'direct' | 'agent';
  delivered: boolean;
  /** Signing services that do not have the key yet, or cannot be seen to have it. */
  pending: string[];
  /** Why the key waits, where waiting alone may not be enough. */
  reason?: string;
}

const DIRECT_READER_REASON = 'A Robin that reads its keys from Robin Admin counts as the signer once it has asked for one, '
  + `which it does when it sends mail, in the last ${DKIM_KEY_READER_EVIDENCE_DAYS} days with an API key that has only the dkim:read-key scope.`;
const NO_SIGNER_REASON = `No Robin or Rspamd is known to sign. ${DIRECT_READER_REASON} `
  + 'Otherwise turn on DKIM signing in a managed Robin or Rspamd config, or put the key in place and promote it by hand.';
const UNMANAGED_RSPAMD_REASON = 'Robin Admin does not manage this Rspamd\'s dkim_signing.conf and knows no Robin that signs, so Rspamd may be the signer. '
  + `${DIRECT_READER_REASON} If Rspamd signs, put the key in place there and promote it by hand.`;

const NO_AGENT_ROBIN_REASON = 'A Robin signs with key files but has no config agent to place them. Give it one, set its dkimSigning.keySource to '
  + '"robin-admin", or put the key in place and promote it by hand.';
const NO_AGENT_RSPAMD_REASON = 'An Rspamd has DKIM signing on in its managed dkim_signing.conf but no config agent to place key files. Give it one, '
  + 'turn its DKIM signing off if it does not sign, or put the key in place and promote it by hand.';

/** Whether the agent applied, without error and in place, the current manifest and it holds the file. */
function agentPlacedFile(snapshot: ManagedServiceSnapshot, fileName: string): boolean {
  const manifest = manifestOf(snapshot);
  const status = snapshot.syncStatus;
  return manifest.files.some((file) => file.fileName === fileName)
    && status !== null
    && status.lastApplyStatus === 'succeeded'
    && status.lastAppliedSha256 === manifest.sha256
    && !appliedOnlyAsStaging(status);
}

/**
 * Whether every signer that needs a key's file has it: each Robin that signs,
 * unless it has no config agent and reads its keys from Robin Admin, and each Rspamd whose DKIM signing is managed
 * and on. An Rspamd whose DKIM file is not managed gets no keys from here; it
 * holds a key back only when no Robin is known to sign, as it is then the
 * likely signer. A Robin is known to sign from its managed config, or from
 * reading its keys from Robin Admin lately. With no signer known, nothing shows
 * that the key would sign, so it waits.
 */
export async function checkRobinDkimKeyDelivery(key: { domain: string; signDomain: string; selector: string }): Promise<DkimKeyDelivery> {
  const fileName = dkimKeyFileName({ domain: key.signDomain.toLowerCase(), selector: key.selector });
  const pending: string[] = [];
  let signers = 0;
  let robinSigns = false;
  let reason: string | undefined;
  for (const service of await getEnabledFleetServices('robin')) {
    const snapshot = await loadManagedServiceSnapshot(service.serviceId);
    const signing = snapshot && robinDkimSigning(snapshot.files);
    if (!signing) continue;
    robinSigns = true;
    const hasAgent = commandAgentFor(service, 'config') !== null;
    if (!hasAgent && signing.keySource === 'robin-admin') continue;
    signers += 1;
    if (!hasAgent) reason = NO_AGENT_ROBIN_REASON;
    if (!hasAgent || !agentPlacedFile(snapshot, fileName)) pending.push(service.name || service.serviceId);
  }
  robinSigns ||= await dkimKeyReaderUsedRecently();
  const rspamdFileName = dkimKeyFileName(key);
  for (const service of await getEnabledFleetServices('rspamd')) {
    const snapshot = await loadManagedServiceSnapshot(service.serviceId);
    if (!snapshot) continue;
    const signing = snapshot.files.find((file) => file.fileName === DKIM_SIGNING_FILE && file.payloadKind === 'text');
    // Rspamd reads no and off as false too, as a file edited by hand may say.
    if (signing ? /^\s*enabled\s*=\s*(?:false|no|off)\b/m.test(signing.payload as string) : robinSigns) continue;
    signers += 1;
    const hasAgent = commandAgentFor(service, 'config') !== null;
    // Before Rspamd counted as a signer such a key was promoted at once: say why it now waits.
    if (!signing) reason = UNMANAGED_RSPAMD_REASON;
    else if (!hasAgent) reason ??= NO_AGENT_RSPAMD_REASON;
    if (!hasAgent || !agentPlacedFile(snapshot, rspamdFileName)) {
      pending.push(service.name || service.serviceId);
    }
  }
  if (signers === 0 && !robinSigns) {
    return { mode: 'direct', delivered: false, pending: ['a DKIM signer (none is known)'], reason: NO_SIGNER_REASON };
  }
  return { mode: signers > 0 ? 'agent' : 'direct', delivered: pending.length === 0, pending, ...(pending.length > 0 && reason && { reason }) };
}
