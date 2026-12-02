/**
 * Local crash reports use the normal authenticated, CSRF-protected API.
 * Sentry remains optional and is loaded only when configured.
 */
import { clientErrorsApi } from '../api/client';
import { clientErrorPayload } from './clientErrorPayload';
import type { ClientErrorReport } from '../types/client-errors';
type SentryReact = typeof import('@sentry/react');

interface ErrorReportingConfig {
  dsn: string;
  environment: string;
  release: string | null;
}

let sentry: SentryReact | null = null;
let windowStarted = 0;
const recent = new Set<string>();

function reportLocally(error: unknown, componentStack?: string | null, source: ClientErrorReport['source'] = 'react'): void {
  const now = Date.now();
  if (now - windowStarted >= 60_000 || now < windowStarted) {
    recent.clear();
    windowStarted = now;
  }
  if (recent.size >= 6) return;
  try {
    const report = clientErrorPayload(error, componentStack, source);
    const fingerprint = JSON.stringify([report.errorName, report.message, report.route, report.buildId, report.stack]);
    if (recent.has(fingerprint)) return;
    recent.add(fingerprint);
    void clientErrorsApi.report(report).catch(() => undefined);
  } catch {
    // Error objects can have throwing getters. Reporting must not break recovery.
  }
}

export function installClientErrorHandlers(): () => void {
  const onError = (event: ErrorEvent) => {
    if (/^(?:chrome|moz|safari|edge)-extension:/.test(event.filename)) return;
    if (event.error instanceof Error) reportLocally(event.error, null, 'window');
  };
  const onRejection = (event: PromiseRejectionEvent) => reportLocally(event.reason, null, 'unhandledrejection');
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

export async function initErrorReporting(): Promise<void> {
  try {
    const base = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/api`;
    const response = await fetch(`${base}/health/client-config`, { credentials: 'same-origin' });
    if (!response.ok) return;
    const body = await response.json() as { data?: { errorReporting?: ErrorReportingConfig | null } };
    const config = body.data?.errorReporting;
    if (!config?.dsn) return;
    // Loaded on demand, so installations without Sentry download none of it.
    const module = await import('@sentry/react');
    module.init({
      dsn: config.dsn,
      environment: config.environment,
      release: config.release ?? undefined,
      tracesSampleRate: 0,
      dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false },
    });
    sentry = module;
  } catch {
    // Error reporting is optional; the app works without it.
  }
}

export function reportClientError(error: unknown, componentStack?: string | null): void {
  reportLocally(error, componentStack);
  sentry?.captureException(error, componentStack ? { contexts: { react: { componentStack } } } : undefined);
}
