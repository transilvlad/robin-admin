import type { ScannersConfig } from '../../types/robin-config';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const HEADER = /^X-Scanner-[A-Za-z0-9-]{1,54}$/i;
const MAX_POLICY_TIMEOUT_SECONDS = 300;

function urlError(value: string): string | null {
  if (/[?#]/.test(value)) return 'must not contain a query or fragment';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname) return 'must use HTTPS';
    if (url.username || url.password) return 'must not contain credentials';
    return null;
  } catch {
    return 'is not a valid URL';
  }
}

/**
 * Mirrors Robin's scanner configuration checks, which refuse the whole file on any error.
 */
export function scannerConfigErrors(config: Partial<ScannersConfig>): string[] {
  const errors: string[] = [];
  const stages = config.stages ?? [];
  const policies = config.policies ?? [];
  const timeouts = new Map<string, number>();

  stages.forEach((stage, i) => {
    const name = `Stage ${stage.id || i + 1}`;
    if (!IDENTIFIER.test(stage.id ?? '')) errors.push(`${name}: ID must be 1-64 letters, digits, '.', '_' or '-'`);
    else if (timeouts.has(stage.id)) errors.push(`${name}: duplicate stage ID`);
    const urlProblem = urlError(stage.url ?? '');
    if (urlProblem) errors.push(`${name}: URL ${urlProblem}`);
    const token = stage.token ?? '';
    if (!token.includes('{$') && !TOKEN.test(token)) errors.push(`${name}: token is missing or has invalid characters`);
    timeouts.set(stage.id, stage.timeoutSeconds ?? 30);
  });

  const policyIds = new Set<string>();
  policies.forEach((policy, i) => {
    const name = `Policy ${policy.id || i + 1}`;
    if (!IDENTIFIER.test(policy.id ?? '')) errors.push(`${name}: ID must be 1-64 letters, digits, '.', '_' or '-'`);
    else if (policyIds.has(policy.id)) errors.push(`${name}: duplicate policy ID`);
    policyIds.add(policy.id);
    const domains = policy.recipientDomains ?? [];
    if (domains.length === 0 || domains.some((d) => d !== '*' && !DOMAIN.test(d))) {
      errors.push(`${name}: recipient domains must be lowercase domains or *`);
    }
    if ((policy.allowedHeaders ?? []).some((h) => !HEADER.test(h))) {
      errors.push(`${name}: allowed headers must use the X-Scanner- namespace`);
    }
    const steps = policy.stages ?? [];
    if (steps.length === 0 || steps.length > 32) errors.push(`${name}: needs 1 to 32 stages`);
    const used = new Set<string>();
    let total = 0;
    steps.forEach((step) => {
      if (!timeouts.has(step.stage) || used.has(step.stage)) {
        errors.push(`${name}: stage "${step.stage}" is unknown or repeated`);
      }
      used.add(step.stage);
      total += timeouts.get(step.stage) ?? 0;
      if (step.profile !== undefined && !IDENTIFIER.test(step.profile)) {
        errors.push(`${name}: profile "${step.profile}" is not a valid identifier`);
      }
    });
    if (total > MAX_POLICY_TIMEOUT_SECONDS) {
      errors.push(`${name}: stage timeouts total ${total}s, above ${MAX_POLICY_TIMEOUT_SECONDS}s`);
    }
  });

  if (config.enabled && (stages.length === 0 || policies.length === 0)) {
    errors.push('Enabled scanning needs at least one stage and one policy');
  }
  return errors;
}
