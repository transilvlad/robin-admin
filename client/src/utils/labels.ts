/** Agent labels as editable text: one `key=value` per line or comma. */
export function labelsToText(labels: Record<string, unknown>): string {
  return Object.entries(labels).map(([key, value]) => `${key}=${String(value)}`).join('\n');
}

/** Parses `key=value` pairs; the server validates the characters. */
export function textToLabels(text: string): { labels: Record<string, string>; error: string | null } {
  const labels: Record<string, string> = {};
  for (const part of text.split(/[\n,]/).map(item => item.trim()).filter(Boolean)) {
    const separator = part.indexOf('=');
    if (separator <= 0 || separator === part.length - 1) return { labels, error: `"${part}" is not key=value` };
    labels[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return { labels, error: null };
}

export function labelList(labels: Record<string, unknown>): string[] {
  return Object.entries(labels).map(([key, value]) => `${key}=${String(value)}`);
}
