/**
 * Server configuration form (server.json5).
 */

import { AlertTriangle } from 'lucide-react';
import { ConfigSection } from './ConfigSection';
import { TextField, NumberField, ToggleField, SelectField } from './ConfigField';
import { ArrayEditor } from './ArrayEditor';
import { FAILURE_ACTION_OPTIONS } from './failureActions';
import type {
  FailureAction,
  PortConfig,
  SecurityRecordPgsqlConfig,
  ServerConfig,
  SubmissionQuota,
} from '../../types/robin-config';

const QUOTA_FIELDS: { key: keyof SubmissionQuota; label: string; suffix?: string }[] = [
  { key: 'messages', label: 'Messages' },
  { key: 'recipients', label: 'Recipients' },
  { key: 'bytes', label: 'Bytes', suffix: 'bytes' },
  { key: 'concurrentConnections', label: 'Concurrent connections' },
  { key: 'authFailures', label: 'Auth failures' },
];

const QUOTA_DEFAULTS: Record<'account' | 'domain', SubmissionQuota> = {
  account: { messages: 200, recipients: 1000, bytes: 104857600, concurrentConnections: 5, authFailures: 20 },
  domain: { messages: 2000, recipients: 10000, bytes: 1073741824, concurrentConnections: 50 },
};

interface ServerConfigFormProps {
  config: Partial<ServerConfig>;
  onChange: (config: Partial<ServerConfig>) => void;
  baseConfig?: Partial<ServerConfig>;
  disabled?: boolean;
}

function PortConfigSection({
  title,
  description,
  config,
  onChange,
  baseConfig,
  disabled,
  showRequireAuthentication = false,
}: {
  title: string;
  description: string;
  config: Partial<PortConfig>;
  onChange: (config: Partial<PortConfig>) => void;
  baseConfig?: Partial<PortConfig>;
  disabled?: boolean;
  showRequireAuthentication?: boolean;
}) {
  const update = <K extends keyof PortConfig>(key: K, value: PortConfig[K]) => {
    onChange({ ...config, [key]: value });
  };

  const isOverridden = (key: keyof PortConfig) => baseConfig && config[key] !== undefined && config[key] !== baseConfig[key];

  return (
    <ConfigSection title={title} description={description} defaultExpanded={false}>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        <NumberField
          label="Backlog"
          value={config.backlog ?? 25}
          onChange={(v) => update('backlog', v)}
          help="Number of connections allowed in the backlog"
          min={1}
          max={1000}
          disabled={disabled}
          isOverridden={isOverridden('backlog')}
        />
        <NumberField
          label="Min pool size"
          value={config.minimumPoolSize ?? 1}
          onChange={(v) => update('minimumPoolSize', v)}
          help="Minimum number of threads in the pool"
          min={1}
          max={100}
          disabled={disabled}
          isOverridden={isOverridden('minimumPoolSize')}
        />
        <NumberField
          label="Max pool size"
          value={config.maximumPoolSize ?? 100}
          onChange={(v) => update('maximumPoolSize', v)}
          help="Maximum number of threads in the pool"
          min={1}
          max={1000}
          disabled={disabled}
          isOverridden={isOverridden('maximumPoolSize')}
        />
        <NumberField
          label="Thread keep alive"
          value={config.threadKeepAliveTime ?? 60}
          onChange={(v) => update('threadKeepAliveTime', v)}
          help="Time (seconds) to keep idle threads alive"
          suffix="sec"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('threadKeepAliveTime')}
        />
        <NumberField
          label="Transactions limit"
          value={config.transactionsLimit ?? 305}
          onChange={(v) => update('transactionsLimit', v)}
          help="Max SMTP transactions per connection"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('transactionsLimit')}
        />
        <NumberField
          label="Recipients limit"
          value={config.recipientsLimit ?? 100}
          onChange={(v) => update('recipientsLimit', v)}
          help="Max recipients per envelope"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('recipientsLimit')}
        />
        <NumberField
          label="Envelope limit"
          value={config.envelopeLimit ?? 100}
          onChange={(v) => update('envelopeLimit', v)}
          help="Max envelopes per connection"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('envelopeLimit')}
        />
        <NumberField
          label="Message size limit"
          value={config.messageSizeLimit ?? 10242400}
          onChange={(v) => update('messageSizeLimit', v)}
          help="Maximum message size in bytes"
          suffix="bytes"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('messageSizeLimit')}
        />
        <NumberField
          label="Error limit"
          value={config.errorLimit ?? 3}
          onChange={(v) => update('errorLimit', v)}
          help="SMTP errors before terminating connection"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('errorLimit')}
        />
      </div>

      <div className="space-y-3 mt-4">
        {showRequireAuthentication && (
          <ToggleField
            label="Require authentication"
            value={config.requireAuthentication ?? false}
            onChange={(v) => update('requireAuthentication', v)}
            help="Make this listener submission-only"
            disabled={disabled}
            isOverridden={isOverridden('requireAuthentication')}
          />
        )}
        <ToggleField
          label="Skip MAIL FROM validation"
          value={config.skipFromValidation ?? false}
          onChange={(v) => update('skipFromValidation', v)}
          help="Skip additional address validation; command syntax is still enforced"
          disabled={disabled}
          isOverridden={isOverridden('skipFromValidation')}
        />
      </div>

      <h4 className="font-medium mt-4 mb-2">DoS Protection</h4>
      <div className="space-y-3">
        <ToggleField
          label="DoS Protection Enabled"
          value={config.dosProtectionEnabled ?? true}
          onChange={(v) => update('dosProtectionEnabled', v)}
          help="Enable denial-of-service protections"
          disabled={disabled}
          isOverridden={isOverridden('dosProtectionEnabled')}
        />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mt-3">
        <NumberField
          label="Max connections/IP"
          value={config.maxConnectionsPerIp ?? 10}
          onChange={(v) => update('maxConnectionsPerIp', v)}
          help="Max concurrent connections per IP (0 to disable)"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('maxConnectionsPerIp')}
        />
        <NumberField
          label="Max total connections"
          value={config.maxTotalConnections ?? 100}
          onChange={(v) => update('maxTotalConnections', v)}
          help="Max total concurrent connections (0 to disable)"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('maxTotalConnections')}
        />
        <NumberField
          label="Rate limit window"
          value={config.rateLimitWindowSeconds ?? 60}
          onChange={(v) => update('rateLimitWindowSeconds', v)}
          help="Rate limit window in seconds"
          suffix="sec"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('rateLimitWindowSeconds')}
        />
        <NumberField
          label="Max connections/window"
          value={config.maxConnectionsPerWindow ?? 30}
          onChange={(v) => update('maxConnectionsPerWindow', v)}
          help="Max new connections per IP within window (0 to disable)"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('maxConnectionsPerWindow')}
        />
        <NumberField
          label="Max commands/minute"
          value={config.maxCommandsPerMinute ?? 100}
          onChange={(v) => update('maxCommandsPerMinute', v)}
          help="Max commands per minute per connection (0 to disable)"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('maxCommandsPerMinute')}
        />
        <NumberField
          label="Min data rate"
          value={config.minDataRateBytesPerSecond ?? 10240}
          onChange={(v) => update('minDataRateBytesPerSecond', v)}
          help="Minimum data transfer rate (0 to disable)"
          suffix="B/s"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('minDataRateBytesPerSecond')}
        />
        <NumberField
          label="Max data timeout"
          value={config.maxDataTimeoutSeconds ?? 300}
          onChange={(v) => update('maxDataTimeoutSeconds', v)}
          help="Maximum data transfer timeout"
          suffix="sec"
          min={1}
          disabled={disabled}
          isOverridden={isOverridden('maxDataTimeoutSeconds')}
        />
        <NumberField
          label="Command timeout"
          value={config.commandTimeoutSeconds ?? 300}
          onChange={(v) => update('commandTimeoutSeconds', v)}
          help="Maximum time to receive one command line (0 to disable)"
          suffix="sec"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('commandTimeoutSeconds')}
        />
        <NumberField
          label="Session timeout"
          value={config.sessionTimeoutSeconds ?? 1800}
          onChange={(v) => update('sessionTimeoutSeconds', v)}
          help="Connection age after which no further command is read (0 to disable)"
          suffix="sec"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('sessionTimeoutSeconds')}
        />
        <NumberField
          label="Stress command timeout"
          value={config.stressCommandTimeoutSeconds ?? 10}
          onChange={(v) => update('stressCommandTimeoutSeconds', v)}
          help="Maximum time to receive one command or DATA line while the port is under stress (0 to disable)"
          suffix="sec"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('stressCommandTimeoutSeconds')}
        />
        <NumberField
          label="Stress threshold"
          value={config.stressThresholdPercent ?? 80}
          onChange={(v) => update('stressThresholdPercent', v)}
          help="Share of max total connections or max pool size at which the port is under stress (0 to disable)"
          suffix="%"
          min={0}
          max={100}
          disabled={disabled}
          isOverridden={isOverridden('stressThresholdPercent')}
        />
        <NumberField
          label="Tarpit delay"
          value={config.tarpitDelayMillis ?? 1000}
          onChange={(v) => update('tarpitDelayMillis', v)}
          help="Wait before each command over max commands/minute (0 closes the connection instead)"
          suffix="ms"
          min={0}
          disabled={disabled}
          isOverridden={isOverridden('tarpitDelayMillis')}
        />
      </div>
    </ConfigSection>
  );
}

export function ServerConfigForm({ config, onChange, baseConfig, disabled }: ServerConfigFormProps) {
  const update = <K extends keyof ServerConfig>(key: K, value: ServerConfig[K]) => {
    onChange({ ...config, [key]: value });
  };

  const isOverridden = (key: keyof ServerConfig) => baseConfig && config[key] !== undefined && config[key] !== baseConfig[key];
  const traceHeaders = config.traceHeaders ?? {};
  const recipientRouting = config.recipientRouting ?? {};
  const submissionLimits = config.submissionLimits ?? {};
  const securityRecord = config.securityRecord ?? {};
  const recordPgsql = securityRecord.pgsql ?? {};
  const updateRecordPgsql = (value: Partial<SecurityRecordPgsqlConfig>) =>
    update('securityRecord', { ...securityRecord, pgsql: { ...recordPgsql, ...value } });

  return (
    <div className="space-y-4">
      <ConfigSection title="General settings" description="Basic server configuration">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <TextField
            label="Hostname"
            value={config.hostname ?? ''}
            onChange={(v) => update('hostname', v)}
            help="Hostname to declare in welcome message"
            placeholder="example.com"
            disabled={disabled}
            isOverridden={isOverridden('hostname')}
          />
          <TextField
            label="Bind address"
            value={config.bind ?? '::'}
            onChange={(v) => update('bind', v)}
            help="Interface the server will bind to (default: ::)"
            placeholder="::"
            disabled={disabled}
            isOverridden={isOverridden('bind')}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Ports" description="SMTP port configuration">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <NumberField
            label="SMTP Port"
            value={config.smtpPort ?? 25}
            onChange={(v) => update('smtpPort', v)}
            help="Standard SMTP port (0 to disable)"
            min={0}
            max={65535}
            disabled={disabled}
            isOverridden={isOverridden('smtpPort')}
          />
          <NumberField
            label="Secure Port (SMTPS)"
            value={config.securePort ?? 465}
            onChange={(v) => update('securePort', v)}
            help="SSL/TLS SMTP port (0 to disable)"
            min={0}
            max={65535}
            disabled={disabled}
            isOverridden={isOverridden('securePort')}
          />
          <NumberField
            label="Submission port"
            value={config.submissionPort ?? 587}
            onChange={(v) => update('submissionPort', v)}
            help="Mail submission port (0 to disable)"
            min={0}
            max={65535}
            disabled={disabled}
            isOverridden={isOverridden('submissionPort')}
          />
        </div>
      </ConfigSection>

      <PortConfigSection
        title="SMTP Port Configuration"
        description="Settings for port 25"
        config={config.smtpConfig ?? {}}
        onChange={(v) => update('smtpConfig', v as PortConfig)}
        baseConfig={baseConfig?.smtpConfig}
        disabled={disabled}
      />

      <PortConfigSection
        title="Secure port configuration"
        description="Settings for port 465 (SMTPS)"
        config={config.secureConfig ?? {}}
        onChange={(v) => update('secureConfig', v as PortConfig)}
        baseConfig={baseConfig?.secureConfig}
        disabled={disabled}
        showRequireAuthentication
      />

      <PortConfigSection
        title="Submission port configuration"
        description="Settings for port 587"
        config={config.submissionConfig ?? {}}
        onChange={(v) => update('submissionConfig', v as PortConfig)}
        baseConfig={baseConfig?.submissionConfig}
        disabled={disabled}
        showRequireAuthentication
      />

      <ConfigSection title="Protocol features" description="SMTP extension support">
        <div className="space-y-3">
          <ToggleField
            label="AUTH Support"
            value={config.auth ?? true}
            onChange={(v) => update('auth', v)}
            help="Advertise AUTH extension"
            disabled={disabled}
            isOverridden={isOverridden('auth')}
          />
          <ToggleField
            label="STARTTLS Support"
            value={config.starttls ?? true}
            onChange={(v) => update('starttls', v)}
            help="Advertise STARTTLS extension"
            disabled={disabled}
            isOverridden={isOverridden('starttls')}
          />
          <ToggleField
            label="CHUNKING Support"
            value={config.chunking ?? true}
            onChange={(v) => update('chunking', v)}
            help="Advertise CHUNKING (BDAT) extension"
            disabled={disabled}
            isOverridden={isOverridden('chunking')}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Trace headers" description="Headers prepended to inbound mail after scanning">
        <div className="space-y-3">
          <ToggleField
            label="Authentication-Results"
            value={traceHeaders.authenticationResults ?? true}
            onChange={(v) => update('traceHeaders', { ...traceHeaders, authenticationResults: v })}
            help="Add an RFC 8601 Authentication-Results header"
            disabled={disabled}
          />
          <ToggleField
            label="Spam headers"
            value={traceHeaders.spam ?? true}
            onChange={(v) => update('traceHeaders', { ...traceHeaders, spam: v })}
            help="Add X-Spam-Status, X-Spam-Score and X-Spam-Flag from the Rspamd scan"
            disabled={disabled}
          />
        </div>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-2">
          Turn these off where messages must be stored exactly as received, such as journal archives.
        </p>
      </ConfigSection>

      <ConfigSection
        title="Submission controls"
        description="Sender authorization, routing and quotas"
        defaultExpanded={Boolean(config.senderAuthorization?.enabled || recipientRouting.enabled || submissionLimits.enabled)}
      >
        <div className="space-y-3">
          <ToggleField
            label="Sender authorization"
            value={config.senderAuthorization?.enabled ?? false}
            onChange={(v) => update('senderAuthorization', { ...config.senderAuthorization, enabled: v })}
            help="Require explicit SQL sender grants for MAIL FROM and From/Sender headers"
            disabled={disabled}
          />
          <ToggleField
            label="Recipient routing"
            value={recipientRouting.enabled ?? false}
            onChange={(v) => update('recipientRouting', { ...recipientRouting, enabled: v })}
            help="Canonical SQL routing using users, aliases and mail domains"
            disabled={disabled}
          />
          {recipientRouting.enabled && (
            <>
              <ToggleField
                label="Allow external forwarding"
                value={recipientRouting.allowExternalForwarding ?? false}
                onChange={(v) => update('recipientRouting', { ...recipientRouting, allowExternalForwarding: v })}
                help="Allow aliases to expand to external addresses"
                disabled={disabled}
              />
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <NumberField
                  label="Max alias depth"
                  value={recipientRouting.maxDepth ?? 10}
                  onChange={(v) => update('recipientRouting', { ...recipientRouting, maxDepth: v })}
                  min={1}
                  disabled={disabled}
                />
                <NumberField
                  label="Max expanded recipients"
                  value={recipientRouting.maxRecipients ?? 100}
                  onChange={(v) => update('recipientRouting', { ...recipientRouting, maxRecipients: v })}
                  min={1}
                  disabled={disabled}
                />
              </div>
            </>
          )}
          <ToggleField
            label="Submission limits"
            value={submissionLimits.enabled ?? false}
            onChange={(v) => update('submissionLimits', { ...submissionLimits, enabled: v })}
            help="Per-process quotas keyed by authenticated account and domain"
            disabled={disabled}
          />
          {submissionLimits.enabled && (
            <>
              <NumberField
                label="Quota window"
                value={submissionLimits.windowSeconds ?? 3600}
                onChange={(v) => update('submissionLimits', { ...submissionLimits, windowSeconds: v })}
                suffix="sec"
                min={1}
                disabled={disabled}
              />
              {(['account', 'domain'] as const).map((scope) => (
                <div key={scope}>
                  <h4 className="font-medium mt-2 mb-2">{scope === 'account' ? 'Per account' : 'Per domain'}</h4>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {QUOTA_FIELDS
                      .filter((field) => scope === 'account' || field.key !== 'authFailures')
                      .map((field) => (
                        <NumberField
                          key={field.key}
                          label={field.label}
                          value={submissionLimits[scope]?.[field.key] ?? QUOTA_DEFAULTS[scope][field.key] ?? 0}
                          onChange={(v) => update('submissionLimits', {
                            ...submissionLimits,
                            [scope]: { ...submissionLimits[scope], [field.key]: v },
                          })}
                          suffix={field.suffix}
                          min={0}
                          disabled={disabled}
                        />
                      ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </ConfigSection>

      <ConfigSection
        title="Security records"
        description="Optional per-message security results in PostgreSQL"
        defaultExpanded={recordPgsql.enabled ?? false}
      >
        <div className="space-y-3">
          <ToggleField
            label="Security records enabled"
            value={recordPgsql.enabled ?? false}
            onChange={(v) => updateRecordPgsql({ enabled: v })}
            help="Record bounded scanner results and outcomes for each message"
            disabled={disabled}
          />
          <SelectField
            label="On recording failure"
            value={securityRecord.onFailure ?? 'continue'}
            onChange={(v) => update('securityRecord', { ...securityRecord, onFailure: v as FailureAction })}
            options={FAILURE_ACTION_OPTIONS}
            help="Defer and reject write a record before processing and refuse mail when that fails"
            disabled={disabled}
          />
        </div>
        {recordPgsql.enabled && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
            <TextField
              label="JDBC URL"
              value={recordPgsql.jdbcUrl ?? ''}
              onChange={(v) => updateRecordPgsql({ jdbcUrl: v })}
              placeholder="jdbc:postgresql://localhost:5432/robin"
              disabled={disabled}
            />
            <TextField
              label="Username"
              value={recordPgsql.username ?? ''}
              onChange={(v) => updateRecordPgsql({ username: v })}
              disabled={disabled}
            />
            <TextField
              label="Password"
              value={recordPgsql.password ?? ''}
              onChange={(v) => updateRecordPgsql({ password: v })}
              help="Use a secret reference such as {$secret:ROBIN_SECURITY_DB_PASSWORD}"
              type="password"
              disabled={disabled}
            />
            <TextField
              label="Table name"
              value={recordPgsql.tableName ?? 'robin_security_record'}
              onChange={(v) => updateRecordPgsql({ tableName: v })}
              help="Created automatically with monthly partitions"
              disabled={disabled}
            />
            <NumberField
              label="Retention"
              value={recordPgsql.retentionMonths ?? 12}
              onChange={(v) => updateRecordPgsql({ retentionMonths: v })}
              suffix="months"
              min={1}
              max={120}
              disabled={disabled}
            />
            <NumberField
              label="Max pool size"
              value={recordPgsql.maxPoolSize ?? 4}
              onChange={(v) => updateRecordPgsql({ maxPoolSize: v })}
              help="Raise for defer or reject under high concurrency"
              min={1}
              max={16}
              disabled={disabled}
            />
            <NumberField
              label="Write timeout"
              value={recordPgsql.writeTimeoutMillis ?? 5000}
              onChange={(v) => updateRecordPgsql({ writeTimeoutMillis: v })}
              suffix="ms"
              min={250}
              max={30000}
              disabled={disabled}
            />
          </div>
        )}
      </ConfigSection>

      <ConfigSection title="TLS Certificates" description="SSL/TLS certificate configuration">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <TextField
            label="PEM Certificate"
            value={config.pemCert ?? ''}
            onChange={(v) => update('pemCert', v)}
            help="Path to PEM certificate file (takes precedence over JKS)"
            placeholder="/path/to/cert.pem"
            disabled={disabled}
            isOverridden={isOverridden('pemCert')}
          />
          <TextField
            label="PEM Private Key"
            value={config.pemKey ?? ''}
            onChange={(v) => update('pemKey', v)}
            help="Path to PEM private key (PKCS8 format)"
            placeholder="/path/to/key.pem"
            disabled={disabled}
            isOverridden={isOverridden('pemKey')}
          />
          <TextField
            label="Keystore path"
            value={config.keystore ?? ''}
            onChange={(v) => update('keystore', v)}
            help="Path to Java keystore (JKS)"
            placeholder="/usr/local/robin/keystore.jks"
            disabled={disabled}
            isOverridden={isOverridden('keystore')}
          />
          <TextField
            label="Keystore password"
            value={config.keystorepassword ?? ''}
            onChange={(v) => update('keystorepassword', v)}
            help="Keystore password or path to password file"
            type="password"
            disabled={disabled}
            isOverridden={isOverridden('keystorepassword')}
          />
          <TextField
            label="Truststore path"
            value={config.truststore ?? ''}
            onChange={(v) => update('truststore', v)}
            help="Path to Java truststore"
            placeholder="/opt/java/openjdk/lib/security/cacerts"
            disabled={disabled}
            isOverridden={isOverridden('truststore')}
          />
          <TextField
            label="Truststore password"
            value={config.truststorepassword ?? ''}
            onChange={(v) => update('truststorepassword', v)}
            help="Truststore password or path to password file"
            type="password"
            disabled={disabled}
            isOverridden={isOverridden('truststorepassword')}
          />
        </div>
        <div className="mt-3">
          <ToggleField
            label="Allow self-signed certificates"
            value={config.allowSelfSigned ?? false}
            onChange={(v) => update('allowSelfSigned', v)}
            help="Accept self-signed certificates from clients"
            disabled={disabled}
            isOverridden={isOverridden('allowSelfSigned')}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Service endpoint" description="Internal service API configuration">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <NumberField
            label="Port"
            value={config.service?.port ?? 8080}
            onChange={(v) => update('service', { ...config.service, port: v } as any)}
            help="Service endpoint port"
            min={0}
            max={65535}
            disabled={disabled}
          />
          <SelectField
            label="Auth type"
            value={config.service?.authType ?? 'none'}
            onChange={(v) => update('service', { ...config.service, authType: v } as any)}
            options={[
              { value: 'none', label: 'None' },
              { value: 'basic', label: 'Basic' },
              { value: 'bearer', label: 'Bearer' },
            ]}
            help="Authentication type"
            disabled={disabled}
          />
          <TextField
            label="Auth value"
            value={config.service?.authValue ?? ''}
            onChange={(v) => update('service', { ...config.service, authValue: v } as any)}
            help="username:password for basic, token for bearer"
            type="password"
            disabled={disabled}
          />
        </div>
        <div className="mt-4">
          <ArrayEditor
            label="Allow list"
            value={config.service?.allowList ?? []}
            onChange={(v) => update('service', { ...config.service, allowList: v } as any)}
            help="IP addresses or CIDR blocks allowed without authentication"
            placeholder="192.168.1.0/24"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="API Endpoint" description="External API configuration">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <NumberField
            label="Port"
            value={config.api?.port ?? 8090}
            onChange={(v) => update('api', { ...config.api, port: v } as any)}
            help="API endpoint port"
            min={0}
            max={65535}
            disabled={disabled}
          />
          <SelectField
            label="Auth type"
            value={config.api?.authType ?? 'none'}
            onChange={(v) => update('api', { ...config.api, authType: v } as any)}
            options={[
              { value: 'none', label: 'None' },
              { value: 'basic', label: 'Basic' },
              { value: 'bearer', label: 'Bearer' },
            ]}
            help="Authentication type"
            disabled={disabled}
          />
          <TextField
            label="Auth value"
            value={config.api?.authValue ?? ''}
            onChange={(v) => update('api', { ...config.api, authValue: v } as any)}
            help="username:password for basic, token for bearer"
            type="password"
            disabled={disabled}
          />
        </div>
        <div className="mt-4">
          <ArrayEditor
            label="Allow list"
            value={config.api?.allowList ?? []}
            onChange={(v) => update('api', { ...config.api, allowList: v } as any)}
            help="IP addresses or CIDR blocks allowed without authentication"
            placeholder="192.168.1.0/24"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="RBL (Realtime Blackhole List)" description="DNS-based blocklist checking">
        <div className="space-y-3">
          <ToggleField
            label="RBL Enabled"
            value={config.rbl?.enabled ?? false}
            onChange={(v) => update('rbl', { ...config.rbl, enabled: v } as any)}
            help="Enable RBL checking"
            disabled={disabled}
          />
          <ToggleField
            label="Reject enabled"
            value={config.rbl?.rejectEnabled ?? false}
            onChange={(v) => update('rbl', { ...config.rbl, rejectEnabled: v } as any)}
            help="Reject messages from blacklisted IPs"
            disabled={disabled}
          />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          <NumberField
            label="Timeout"
            value={config.rbl?.timeoutSeconds ?? 5}
            onChange={(v) => update('rbl', { ...config.rbl, timeoutSeconds: v } as any)}
            help="Max time to wait for RBL responses"
            suffix="sec"
            min={1}
            disabled={disabled}
          />
        </div>
        <div className="mt-4">
          <ArrayEditor
            label="RBL Providers"
            value={config.rbl?.providers ?? []}
            onChange={(v) => update('rbl', { ...config.rbl, providers: v } as any)}
            help="List of RBL providers to check against"
            placeholder="zen.spamhaus.org"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Limits" description="Message and connection limits">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <NumberField
            label="Email size limit"
            value={config.emailSizeLimit ?? 10242400}
            onChange={(v) => update('emailSizeLimit', v)}
            help="Maximum email message size (0 = unlimited)"
            suffix="bytes"
            min={0}
            disabled={disabled}
            isOverridden={isOverridden('emailSizeLimit')}
          />
          <NumberField
            label="Envelopes limit"
            value={config.envelopesLimit ?? 100}
            onChange={(v) => update('envelopesLimit', v)}
            help="Maximum recipients per message (0 = unlimited)"
            min={0}
            disabled={disabled}
            isOverridden={isOverridden('envelopesLimit')}
          />
          <NumberField
            label="DNS Negative TTL"
            value={config.dnsNegativeTtl ?? 300}
            onChange={(v) => update('dnsNegativeTtl', v)}
            help="Cache time for NXDOMAIN/NODATA responses"
            suffix="sec"
            min={0}
            disabled={disabled}
            isOverridden={isOverridden('dnsNegativeTtl')}
          />
        </div>
      </ConfigSection>

      <ConfigSection
        title="Development options"
        description={(
          <span className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
            <AlertTriangle aria-hidden="true" className="h-4 w-4" />
            Do NOT enable in production
          </span>
        )}
        defaultExpanded={false}
        badge="E2E"
      >
        <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-3 mb-4">
          <p className="text-sm text-yellow-800 dark:text-yellow-200">
            These options are for development and testing only. Enabling them in production may compromise security.
          </p>
        </div>
        <div className="space-y-3">
          <ToggleField
            label="Chaos headers"
            value={config.chaosHeaders ?? false}
            onChange={(v) => update('chaosHeaders', v)}
            help="Adds intentionally disruptive headers for exception-path and resilience testing. Dev/e2e only."
            disabled={disabled}
            isOverridden={isOverridden('chaosHeaders')}
          />
          <ToggleField
            label="Rename header"
            value={config.renameHeaderEnabled ?? false}
            onChange={(v) => update('renameHeaderEnabled', v)}
            help="Honour X-Robin-Filename so tests can fetch a message by a stable name. Dev/e2e only."
            disabled={disabled}
            isOverridden={isOverridden('renameHeaderEnabled')}
          />
          <ToggleField
            label="XCLIENT Enabled"
            value={config.xclientEnabled ?? false}
            onChange={(v) => update('xclientEnabled', v)}
            help="Allow XCLIENT so test clients can forge sender/session metadata. Never enable on an untrusted production edge."
            disabled={disabled}
            isOverridden={isOverridden('xclientEnabled')}
          />
        </div>
      </ConfigSection>
    </div>
  );
}
