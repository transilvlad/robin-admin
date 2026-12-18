import type { FleetServiceType } from '../services/service-types.js';
import type { ModuleAlertSeverity } from '../services/alerts/module-alert-policy.js';

export const ALERT_TYPES = [
  'availability',
  'telemetry_stale',
  'postfix_queue',
  'postfix_deferred_age',
  'postfix_bounce_rate',
  'dovecot_auth_failures',
  'cyrus_auth_failures',
  'postgres_connections',
  'postgres_cache_hit',
  'mariadb_connections',
  'mariadb_buffer_pool_hit',
  'mariadb_long_transaction',
  'mariadb_replica_lag',
  'redis_hit_ratio',
  'clamav_database_age',
  'dkim_signing_failures',
  'monitoring_issue',
  'email_delivery_failure',
  'telemetry_rule',
  'logs_rule',
  'logs_pipeline_health',
  'host_ssh_keys',
  'host_sshd',
  'host_network',
  'host_privilege',
  'host_integrity',
  'host_unknown_login',
  'host_password_login',
  'host_failed_auth_rate',
  'host_patching',
  'host_security_stale',
  'host_ssh_gate_open',
  'approval_reported',
  'module_alert',
] as const;

export type AlertType = (typeof ALERT_TYPES)[number];
export type AlertServiceType = FleetServiceType | 'monitoring';
export type AlertWebhookAdapter = 'slack' | 'generic' | 'sentry' | 'email' | 'teams' | 'pagerduty' | 'beacon';
export type AlertEventKind = 'failure' | 'repeat' | 'recovery' | 'test' | 'dismissed';
export type AlertDeliveryStatus = 'pending' | 'processing' | 'accepted' | 'failed' | 'cancelled' | 'expired';
export type JsonRecord = Record<string, unknown>;

export interface AlertSubscription {
  alertType: AlertType;
  enabled: boolean;
  threshold: number | null;
  moduleSlug?: string;
  moduleCategory?: string;
}

export interface ModuleAlertSource {
  slug: string;
  category: string;
  publisherKeyId: number;
  severity: ModuleAlertSeverity;
}

export interface AlertWebhook {
  id: number;
  name: string;
  adapter: AlertWebhookAdapter;
  enabled: boolean;
  hasSecret: boolean;
  subscriptions: AlertSubscription[];
  consecutiveFailures: number;
  repeatIntervalSeconds: number | null;
  notifyRecovery: boolean;
  pausedAt: Date | null;
  pausedUntil: Date | null;
  pauseReason: string | null;
  /** Sentry destinations: optional settings that let recoveries resolve the issue. */
  sentryOrg: string | null;
  sentryApiUrl: string | null;
  hasSentryToken: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AlertCatalogEntry {
  key: AlertType;
  moduleSlug?: string;
  moduleCategory?: string;
  label: string;
  description: string;
  serviceTypes: AlertServiceType[];
  unit: 'none' | 'seconds' | 'messages' | 'percent' | 'failures';
  direction: 'boolean' | 'above' | 'below';
  defaultThreshold: number | null;
  minimum: number | null;
  maximum: number | null;
}

export interface AlertDelivery {
  id: number;
  notificationId: string;
  webhookId: number | null;
  webhookName: string;
  fleetServiceId: number | null;
  monitoringIssueId: number | null;
  telemetryAlertIssueId?: string | null;
  moduleAlertSource?: ModuleAlertSource | null;
  serviceId: string;
  serviceName: string;
  serviceType: AlertServiceType;
  alertType: AlertType;
  eventKind: AlertEventKind;
  status: AlertDeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  responseStatus: number | null;
  error: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface AlertEvidence {
  alertType: AlertType;
  fleetServiceId: number;
  serviceId: string;
  serviceName: string;
  serviceType: FleetServiceType;
  observationKey: string;
  failing: boolean | null;
  value: number | boolean | null;
  threshold: number | null;
  unit: AlertCatalogEntry['unit'];
  observedAt: Date;
}
