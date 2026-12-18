// Robin streams a whole message to clamd, with the Received header it adds
// after checking the message against its size limit. A clamd that takes no
// more than that limit refuses the largest messages, which Robin then defers.

// Robin's listeners, each with its own limit (ServerConfig), and their
// default limit (ListenerConfig.getEmailSizeLimit).
const ROBIN_LISTENERS = ['smtpConfig', 'secureConfig', 'submissionConfig'];
const ROBIN_DEFAULT_MESSAGE_SIZE_LIMIT = 10242400;

// Room above the message size limit for the headers Robin adds.
export const STREAM_HEADROOM_BYTES = 64 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A config file with a server's override on top, as Robin merges them
 * (ConfigStoreSyncManager): objects key by key, ignoring keys the base lacks.
 */
export function withOverride(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) {
    return override === undefined || override === null || base === undefined || base === null ? base : override;
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key in merged) {
      merged[key] = isObject(merged[key]) && isObject(value) ? withOverride(merged[key], value) : value;
    }
  }
  return merged;
}

/** The largest message any Robin listener accepts, in bytes, from server.json5. */
export function largestMessageSizeLimit(serverConfig: unknown): number {
  const server = isObject(serverConfig) ? serverConfig : {};
  return Math.max(...ROBIN_LISTENERS.map((name) => {
    const listener = isObject(server[name]) ? server[name] : {};
    const limit = listener.messageSizeLimit ?? listener.emailSizeLimit;
    // Robin also reads a limit written as a string of digits.
    const bytes = typeof limit === 'string' && /^\d+$/.test(limit) ? Number(limit) : limit;
    return typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : ROBIN_DEFAULT_MESSAGE_SIZE_LIMIT;
  }));
}

/** A clamd.conf size ("25M", "512K", "1G" or bytes) in bytes, or null for one clamd refuses. */
export function clamavSizeBytes(value: string | null | undefined): number | null {
  const match = value?.trim().match(/^(\d+)([KMG])?$/i);
  if (!match) return null;
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[(match[2] ?? '').toUpperCase() as 'K' | 'M' | 'G'] ?? 1;
  return Number(match[1]) * unit;
}

/** Whether clamd's stream limit leaves room for Robin's largest message. */
export function streamLimitTooSmall(streamMaxLength: string | null | undefined, messageSizeLimit: number): boolean {
  const stream = clamavSizeBytes(streamMaxLength);
  return stream !== null && stream < messageSizeLimit + STREAM_HEADROOM_BYTES;
}
