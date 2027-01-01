/**
 * A new DKIM key is stored as `staged` and signs nothing until two things
 * hold: its TXT record at `<selector>._domainkey.<signDomain>` carries its
 * public key, and every signer that needs the key has it. Robin's signing
 * lookup reads only the active selector, so until then the current key keeps
 * signing. Maintenance checks each staged key on every run and promotes it,
 * retiring the key it replaces in the same transaction.
 */

import { Resolver } from 'dns/promises';
import { createAuditEntry } from '../db/queries/audit.js';
import {
  listStagedSelectors,
  promoteStagedSelector,
  recordStagedSelectorChecks,
  type DkimSigningSelector,
  type StagedDkimSelector,
} from '../db/queries/rspamd.js';
import { logger } from '../logger.js';
import { AuditActions } from '../middleware/audit.js';
import { checkRobinDkimKeyDelivery, type DkimKeyDelivery } from './fleet-agent-sync.js';

const DNS_TIMEOUT_MS = 5000;

export type TxtLookup = (name: string) => Promise<string[][]>;

function defaultTxtLookup(): TxtLookup {
  const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 });
  return (name) => resolver.resolveTxt(name);
}

function normalizeKey(value: string): string {
  return value.replace(/\s+/g, '');
}

/** The p= value of a DKIM TXT record, or null when it has none. */
export function dkimRecordPublicKey(record: string): string | null {
  for (const tag of record.split(';')) {
    const separator = tag.indexOf('=');
    if (separator < 0) continue;
    if (tag.slice(0, separator).trim().toLowerCase() === 'p') {
      return normalizeKey(tag.slice(separator + 1));
    }
  }
  return null;
}

/**
 * Whether `<selector>._domainkey.<signDomain>` publishes this public key, as
 * this server's resolver sees it. Any failure to resolve counts as not yet.
 */
export async function dkimDnsMatches(
  selector: string,
  signDomain: string,
  publicKeyP: string,
  lookup: TxtLookup = defaultTxtLookup()
): Promise<boolean> {
  const expected = normalizeKey(publicKeyP);
  if (!expected) return false;
  try {
    const records = await lookup(`${selector}._domainkey.${signDomain}`);
    return records.some((chunks) => dkimRecordPublicKey(chunks.join('')) === expected);
  } catch {
    return false;
  }
}

export interface StagedSelectorCheck {
  dnsVerified: boolean;
  delivery: DkimKeyDelivery;
}

export interface StagingDependencies {
  lookup?: TxtLookup;
  checkDelivery?: typeof checkRobinDkimKeyDelivery;
}

/** Check one staged key's DNS record and delivery, and record what was found. */
export async function checkStagedSelector(
  staged: Pick<StagedDkimSelector, 'id' | 'domain' | 'selector' | 'signDomain' | 'publicKeyP'>,
  dependencies: StagingDependencies = {}
): Promise<StagedSelectorCheck> {
  const [dnsVerified, delivery] = await Promise.all([
    dkimDnsMatches(staged.selector, staged.signDomain, staged.publicKeyP, dependencies.lookup),
    (dependencies.checkDelivery ?? checkRobinDkimKeyDelivery)({ domain: staged.domain, signDomain: staged.signDomain, selector: staged.selector }),
  ]);
  await recordStagedSelectorChecks(staged.id, { dnsVerified, delivered: delivery.delivered });
  return { dnsVerified, delivery };
}

// The reason each staged key was last logged as held for, so a key that waits
// is named once and again only when what holds it changes.
const loggedHolds = new Map<number, string>();

/**
 * A key whose DNS record is published but whose delivery gives a reason is not
 * going to be promoted by waiting, as one staged before an upgrade that added a
 * delivery rule. Nobody may be looking at its page, so the log says it too.
 */
function logHeldKey(staged: StagedDkimSelector, check: StagedSelectorCheck): void {
  const reason = check.dnsVerified && !check.delivery.delivered ? check.delivery.reason : undefined;
  if (!reason) {
    loggedHolds.delete(staged.id);
    return;
  }
  if (loggedHolds.get(staged.id) === reason) return;
  loggedHolds.set(staged.id, reason);
  logger.warn('DKIM key is not promoted: its DNS record is published, but a signer cannot be seen to have it', {
    domain: staged.domain,
    selector: staged.selector,
    pending: check.delivery.pending,
    reason,
  });
}

/**
 * Promote a staged key once both checks pass. Returns the promoted selector,
 * or null while it waits.
 */
export async function promoteIfReady(
  staged: StagedDkimSelector,
  dependencies: StagingDependencies = {}
): Promise<{ check: StagedSelectorCheck; promoted: DkimSigningSelector | null }> {
  const check = await checkStagedSelector(staged, dependencies);
  logHeldKey(staged, check);
  if (!check.dnsVerified || !check.delivery.delivered) {
    return { check, promoted: null };
  }
  const promoted = await promoteStagedSelector(staged.id);
  if (promoted) {
    logger.info('DKIM key promoted: its DNS record is published and its signers have it', {
      domain: staged.domain,
      selector: staged.selector,
      delivery: check.delivery.mode,
    });
    try {
      await createAuditEntry(null, AuditActions.RSPAMD_DKIM_KEY_PROMOTE, 'rspamd_dkim_selector', String(promoted.id), null, {
        domain: staged.domain,
        selector: staged.selector,
        automatic: true,
        dnsVerified: true,
        delivered: true,
        delivery: check.delivery.mode,
      }, null);
    } catch (error) {
      logger.error('Failed to create audit log entry', { error: (error as Error).message, action: AuditActions.RSPAMD_DKIM_KEY_PROMOTE });
    }
  }
  return { check, promoted };
}

/** Check every staged key and promote those that are ready. One failing key does not stop the rest. */
export async function promoteReadyDkimSelectors(dependencies: StagingDependencies = {}): Promise<number> {
  let promoted = 0;
  for (const staged of await listStagedSelectors()) {
    try {
      if ((await promoteIfReady(staged, dependencies)).promoted) promoted += 1;
    } catch (error) {
      logger.warn('DKIM staged key check failed; it is checked again on the next run', {
        domain: staged.domain,
        selector: staged.selector,
        error: (error as Error).message,
      });
    }
  }
  return promoted;
}
