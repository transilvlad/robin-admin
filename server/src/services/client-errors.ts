import { normalizeLogText, truncateLogText } from './log-text.js';

const SECRET = /(["']?(?:password|passwd|secret|token|api[_-]?key|credential|authorization|cookie|signature)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s,;}]+)/gi;

function scrub(value: string, bytes: number): string {
  return truncateLogText(normalizeLogText(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ')
    .replace(/https?:\/\/[^\s)<>"']+/gi, url => {
      const position = url.match(/:\d+:\d+$/)?.[0] ?? '';
      try { return new URL(position ? url.slice(0, -position.length) : url).pathname + position; } catch { return '[url]'; }
    })
    .replace(/\?[^\s"')<>]*/g, '?[redacted]')
    .replace(/(\/(?:reset-password|recovery|invite)\/)[^\s"')<>]*/gi, '$1[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(SECRET, '$1[redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]'), bytes);
}

function stack(value: unknown, bytes: number): string {
  if (typeof value !== 'string') return '';
  return scrub(value.split('\n').filter(line => /^\s*at\s|^[^\s@]*@https?:\/\//.test(line)).slice(0, 16).join('\n'), bytes);
}

export function sanitizeClientError(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.message !== 'string' || !input.message.trim()) return null;
  let route = typeof input.route === 'string' && input.route.startsWith('/') && !input.route.startsWith('//')
    ? input.route.split(/[?#]/)[0] : '/';
  try { route = decodeURIComponent(route); } catch { /* Keep malformed paths masked as text. */ }
  route = route.split(/[?#]/)[0].replace(/(\/(?:reset-password|recovery|invite)\/).*/i, '$1[redacted]')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|\b[\w-]{32,}\b/gi, '[id]');
  return {
    event: 'frontend_crash',
    errorName: typeof input.errorName === 'string' && /^(?:[A-Za-z][A-Za-z0-9]{0,62}Error|Error)$/.test(input.errorName) ? input.errorName : 'Error',
    message: scrub(input.message, 512),
    route: scrub(route, 256).replace(/\s/g, ''),
    buildId: typeof input.buildId === 'string' && /^[A-Za-z0-9._-]{1,96}$/.test(input.buildId) ? input.buildId : 'unknown',
    stack: stack(input.stack, 2048),
    componentStack: stack(input.componentStack, 1024),
    source: typeof input.source === 'string' && ['react', 'window', 'unhandledrejection'].includes(input.source) ? input.source : 'react',
  };
}
