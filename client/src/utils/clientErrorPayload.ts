import type { ClientErrorReport } from '../types/client-errors';

const SECRET = /(["']?(?:password|passwd|secret|token|api[_-]?key|credential|authorization|cookie|signature)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s,;}]+)/gi;

function scrub(value: string, bytes: number): string {
  const clean = value.slice(0, 16384).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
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
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]');
  return new TextDecoder().decode(new TextEncoder().encode(clean).slice(0, bytes)).replace(/\uFFFD$/, '');
}

function stack(value: string | undefined | null, bytes: number): string {
  return scrub((value ?? '').slice(0, 16384).split('\n').filter(line => /^\s*at\s|^[^\s@]*@https?:\/\//.test(line)).slice(0, 16).join('\n'), bytes);
}

export function clientErrorPayload(error: unknown, componentStack?: string | null,
  source: ClientErrorReport['source'] = 'react', pathname = window.location.pathname,
  buildId = import.meta.env.VITE_BUILD_ID ?? 'unknown'): ClientErrorReport {
  let route = pathname.split(/[?#]/)[0];
  try { route = decodeURIComponent(route); } catch { /* Mask malformed paths as text. */ }
  route = route.split(/[?#]/)[0].replace(/(\/(?:reset-password|recovery|invite)\/).*/i, '$1[redacted]')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b|\b[\w-]{32,}\b/gi, '[id]');
  return {
    errorName: error instanceof Error ? scrub(error.name, 64) : 'Error',
    message: scrub(error instanceof Error ? error.message : typeof error === 'string' ? error : 'Non-Error exception', 512),
    route: scrub(route, 256).replace(/\s/g, ''),
    buildId: /^[A-Za-z0-9._-]{1,96}$/.test(buildId) ? buildId : 'unknown',
    stack: error instanceof Error ? stack(error.stack, 2048) : '',
    componentStack: stack(componentStack, 1024),
    source,
  };
}
