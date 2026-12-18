/**
 * DKIM signing keys reach their signers the way the rest of their config does:
 * through the fleet agent.
 *
 * - rspamd: dkim_signing.conf gets a `domain { }` block naming each enabled
 *   domain's active selector, and the sealed private keys ride along as
 *   `dkim/<domain>.<selector>.key` files, which the agent writes under local.d.
 * - Robin: each key Robin may sign with (active, staged, retired until purged)
 *   is shipped as `dkim/<signDomain>.<selector>.key` under Robin's config
 *   directory, the path Robin's keyPath template names. Robin looks the d=
 *   domain and selector up itself, so it gets no map.
 */

export const DKIM_SIGNING_FILE = 'dkim_signing.conf';

const KEY_FILE_DIR = 'dkim/';
const KEY_CONFIG_PATH = '$LOCAL_CONFDIR/local.d/dkim/';

export interface DeliveredDkimKey {
  domain: string;
  selector: string;
}

export function dkimKeyFileName(key: DeliveredDkimKey): string {
  return `${KEY_FILE_DIR}${key.domain}.${key.selector}.key`;
}

const SAFE_DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
const SAFE_SELECTOR = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

/** Whether a value is a plain DNS name: letters, digits and inner hyphens, dot-separated. */
export function isPlainDomainName(domain: string): boolean {
  return domain.length <= 253 && SAFE_DOMAIN.test(domain);
}

/**
 * Whether a domain and selector make a plain file name. A key whose names
 * would not (a domain saved with a slash, say) is left out rather than make
 * the agent refuse the whole apply.
 */
export function isDeliverableKeyName(domain: string, selector: string): boolean {
  return isPlainDomainName(domain) && SAFE_SELECTOR.test(selector);
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The per-domain selector map appended to dkim_signing.conf; empty with no keys. */
export function renderDkimDomainBlock(keys: DeliveredDkimKey[]): string {
  if (keys.length === 0) return '';
  const lines = ['# Signing keys for domains managed in Robin Admin.', 'domain {'];
  for (const key of keys) {
    lines.push(`  ${quote(key.domain)} {`);
    lines.push(`    path = ${quote(`${KEY_CONFIG_PATH}${key.domain}.${key.selector}.key`)};`);
    lines.push(`    selector = ${quote(key.selector)};`);
    lines.push('  }');
  }
  lines.push('}', '');
  return lines.join('\n');
}
