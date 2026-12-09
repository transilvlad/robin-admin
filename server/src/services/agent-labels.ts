/** Agent labels are short key/value strings that grants and other selectors match on. */

const LABEL_KEY = /^[a-z0-9](?:[a-z0-9._/-]{0,61}[a-z0-9])?$/;
const LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
export const MAX_AGENT_LABELS = 16;

export class AgentLabelError extends Error {}

/** Validates labels; throws AgentLabelError with a message safe to return to the client. */
export function parseAgentLabels(input: unknown): Record<string, string> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new AgentLabelError('Labels must be an object of strings');
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_AGENT_LABELS) throw new AgentLabelError(`At most ${MAX_AGENT_LABELS} labels are allowed`);
  const labels: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!LABEL_KEY.test(key)) {
      throw new AgentLabelError(`Invalid label key "${key.slice(0, 64)}": use lowercase letters, digits, ".", "_", "-" or "/"`);
    }
    if (typeof value !== 'string' || !LABEL_VALUE.test(value)) {
      throw new AgentLabelError(`Invalid value for label "${key}": use letters, digits, ".", "_" or "-"`);
    }
    labels[key] = value;
  }
  return labels;
}
