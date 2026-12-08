/**
 * Queue configuration form (queue.json5).
 */

import { ConfigSection } from './ConfigSection';
import { TextField, NumberField, ToggleField } from './ConfigField';
import type { QueueConfig, RetryBackoffConfig } from '../../types/robin-config';

const MIB = 1024 * 1024;

interface QueueConfigFormProps {
  config: Partial<QueueConfig>;
  onChange: (config: Partial<QueueConfig>) => void;
  baseConfig?: Partial<QueueConfig>;
  disabled?: boolean;
}

export function QueueConfigForm({ config, onChange, baseConfig, disabled }: QueueConfigFormProps) {
  const update = <K extends keyof QueueConfig>(key: K, value: QueueConfig[K]) => {
    onChange({ ...config, [key]: value });
  };

  const isOverridden = (key: keyof QueueConfig) => 
    baseConfig && config[key] !== undefined && JSON.stringify(config[key]) !== JSON.stringify(baseConfig[key]);

  const retry = config.retry ?? {};
  const updateRetry = (patch: Partial<RetryBackoffConfig>) => update('retry', { ...retry, ...patch });
  const diskSafety = config.diskSafety ?? {};
  const workerThreads = config.workerThreads ?? Math.max(2, Math.min(8, config.maxClaimBatch ?? 10));

  return (
    <div className="space-y-4">
      <ConfigSection title="Delivery dispatcher" description="Continuous delivery workers and claims">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <NumberField
            label="Start delay"
            value={config.startDelaySeconds ?? 10}
            onChange={(v) => update('startDelaySeconds', v)}
            help="Delay before the dispatcher starts delivering"
            suffix="sec"
            min={0}
            disabled={disabled}
            isOverridden={isOverridden('startDelaySeconds')}
          />
          <NumberField
            label="Housekeeping interval"
            value={config.housekeepingIntervalSeconds ?? 30}
            onChange={(v) => update('housekeepingIntervalSeconds', v)}
            help="Queue housekeeping interval, not delivery polling frequency"
            suffix="sec"
            min={1}
            disabled={disabled}
            isOverridden={isOverridden('housekeepingIntervalSeconds')}
          />
          <NumberField
            label="Max claim batch"
            value={config.maxClaimBatch ?? 10}
            onChange={(v) => update('maxClaimBatch', v)}
            help="Most messages claimed per dispatch"
            min={1}
            disabled={disabled}
            isOverridden={isOverridden('maxClaimBatch')}
          />
          <NumberField
            label="Worker threads"
            value={workerThreads}
            onChange={(v) => update('workerThreads', v)}
            help="Concurrent delivery workers"
            min={1}
            disabled={disabled}
            isOverridden={isOverridden('workerThreads')}
          />
          <NumberField
            label="Max in flight"
            value={config.maxInFlight ?? workerThreads}
            onChange={(v) => update('maxInFlight', v)}
            help="Deliveries running or waiting for a worker"
            min={1}
            disabled={disabled}
            isOverridden={isOverridden('maxInFlight')}
          />
          <NumberField
            label="Max per destination"
            value={config.maxConcurrentPerDestination ?? 0}
            onChange={(v) => update('maxConcurrentPerDestination', v)}
            help="Concurrent deliveries per destination (0 = unlimited)"
            min={0}
            disabled={disabled}
            isOverridden={isOverridden('maxConcurrentPerDestination')}
          />
          <NumberField
            label="Destination defer"
            value={config.destinationDeferSeconds ?? 5}
            onChange={(v) => update('destinationDeferSeconds', v)}
            help="Wait when a destination is saturated; no delivery attempt is counted"
            suffix="sec"
            min={1}
            disabled={disabled}
            isOverridden={isOverridden('destinationDeferSeconds')}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Retry backoff" description="Delivery retries before permanent failure" defaultExpanded={false}>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <NumberField
            label="Total retries"
            value={retry.totalRetries ?? 30}
            onChange={(v) => updateRetry({ totalRetries: v })}
            min={0}
            disabled={disabled}
          />
          <NumberField
            label="First wait"
            value={retry.firstWaitMinutes ?? 1}
            onChange={(v) => updateRetry({ firstWaitMinutes: v })}
            suffix="min"
            min={1}
            disabled={disabled}
          />
          <NumberField
            label="Growth factor"
            value={retry.growthFactor ?? 1.2}
            onChange={(v) => updateRetry({ growthFactor: v })}
            help="Multiplier applied to each successive wait"
            min={1}
            step={0.1}
            disabled={disabled}
          />
          <NumberField
            label="Max wait"
            value={retry.maxWaitSeconds ?? 14400}
            onChange={(v) => updateRetry({ maxWaitSeconds: v })}
            help="Longest wait between retries"
            suffix="sec"
            min={1}
            disabled={disabled}
          />
          <NumberField
            label="Jitter fraction"
            value={retry.jitterFraction ?? 0}
            onChange={(v) => updateRetry({ jitterFraction: v })}
            help="Random variation applied to each wait"
            min={0}
            max={1}
            step={0.05}
            disabled={disabled}
          />
          <NumberField
            label="Max age"
            value={retry.maxAgeSeconds ?? 0}
            onChange={(v) => updateRetry({ maxAgeSeconds: v })}
            help="Give up after this age (0 = count only; 432000 is five days)"
            suffix="sec"
            min={0}
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Disk safety" description="Refuse durable writes when disk space runs low" defaultExpanded={false}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <ToggleField
            label="Enabled"
            value={diskSafety.enabled ?? true}
            onChange={(v) => update('diskSafety', { ...diskSafety, enabled: v })}
            disabled={disabled}
          />
          <NumberField
            label="Minimum free space"
            value={Math.round((diskSafety.minUsableBytes ?? MIB * 1024) / MIB)}
            onChange={(v) => update('diskSafety', { ...diskSafety, minUsableBytes: v * MIB })}
            help="Usable space required on the queue and storage volumes"
            suffix="MiB"
            min={0}
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="MapDB Backend" description="File-based queue persistence (default)" defaultExpanded={config.queueMapDB?.enabled ?? true}>
        <ToggleField
          label="MapDB Enabled"
          value={config.queueMapDB?.enabled ?? true}
          onChange={(v) => update('queueMapDB', { ...config.queueMapDB, enabled: v })}
          help="Enable MapDB for file-based queue persistence"
          disabled={disabled}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          <TextField
            label="Queue file"
            value={config.queueMapDB?.queueFile ?? '/usr/local/robin/relayQueue.db'}
            onChange={(v) => update('queueMapDB', { ...config.queueMapDB, queueFile: v })}
            help="Path to queue file for persisting undelivered messages"
            placeholder="/usr/local/robin/relayQueue.db"
            disabled={disabled}
          />
          <NumberField
            label="Concurrency scale"
            value={config.queueMapDB?.concurrencyScale ?? 32}
            onChange={(v) => update('queueMapDB', { ...config.queueMapDB, concurrencyScale: v })}
            help="MapDB concurrency scale (defaults to 32)"
            min={1}
            max={128}
            disabled={disabled}
          />
          <ToggleField
            label="Validate on startup"
            value={config.queueMapDB?.validateOnStartup ?? true}
            onChange={(v) => update('queueMapDB', { ...config.queueMapDB, validateOnStartup: v })}
            help="Check queue indexes at startup and fail clearly on corruption"
            disabled={disabled}
          />
          <NumberField
            label="Max validation entries"
            value={config.queueMapDB?.maxValidationEntries ?? 100}
            onChange={(v) => update('queueMapDB', { ...config.queueMapDB, maxValidationEntries: v })}
            help="Most entries checked during startup validation"
            min={0}
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Redis backend" description="Redis-based queue (AWS Elasticache compatible)" defaultExpanded={config.queueRedis?.enabled ?? false}>
        <ToggleField
          label="Redis enabled"
          value={config.queueRedis?.enabled ?? false}
          onChange={(v) => update('queueRedis', { ...config.queueRedis, enabled: v })}
          help="Enable Redis for distributed queue persistence"
          disabled={disabled}
        />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
          <TextField
            label="Host"
            value={config.queueRedis?.host ?? 'localhost'}
            onChange={(v) => update('queueRedis', { ...config.queueRedis, host: v })}
            help="Redis server hostname or IP"
            placeholder="localhost"
            disabled={disabled}
          />
          <NumberField
            label="Port"
            value={config.queueRedis?.port ?? 6379}
            onChange={(v) => update('queueRedis', { ...config.queueRedis, port: v })}
            help="Redis server port"
            min={1}
            max={65535}
            disabled={disabled}
          />
          <TextField
            label="Queue key"
            value={config.queueRedis?.queueKey ?? 'robin:queue'}
            onChange={(v) => update('queueRedis', { ...config.queueRedis, queueKey: v })}
            help="Redis key name for the queue LIST"
            placeholder="robin:queue"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="MariaDB Backend" description="MariaDB-based queue persistence" defaultExpanded={config.queueMariaDB?.enabled ?? false}>
        <ToggleField
          label="MariaDB Enabled"
          value={config.queueMariaDB?.enabled ?? false}
          onChange={(v) => update('queueMariaDB', { ...config.queueMariaDB, enabled: v })}
          help="Enable MariaDB for queue persistence"
          disabled={disabled}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          <TextField
            label="JDBC URL"
            value={config.queueMariaDB?.jdbcUrl ?? ''}
            onChange={(v) => update('queueMariaDB', { ...config.queueMariaDB, jdbcUrl: v })}
            help="MariaDB JDBC connection URL"
            placeholder="jdbc:mariadb://localhost:3306/robin"
            disabled={disabled}
          />
          <TextField
            label="Table name"
            value={config.queueMariaDB?.tableName ?? 'queue'}
            onChange={(v) => update('queueMariaDB', { ...config.queueMariaDB, tableName: v })}
            help="Queue table name"
            placeholder="queue"
            disabled={disabled}
          />
          <TextField
            label="Username"
            value={config.queueMariaDB?.username ?? ''}
            onChange={(v) => update('queueMariaDB', { ...config.queueMariaDB, username: v })}
            placeholder="robin"
            disabled={disabled}
          />
          <TextField
            label="Password"
            value={config.queueMariaDB?.password ?? ''}
            onChange={(v) => update('queueMariaDB', { ...config.queueMariaDB, password: v })}
            type="password"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="PostgreSQL Backend" description="PostgreSQL-based queue persistence" defaultExpanded={config.queuePgSQL?.enabled ?? false}>
        <ToggleField
          label="PostgreSQL Enabled"
          value={config.queuePgSQL?.enabled ?? false}
          onChange={(v) => update('queuePgSQL', { ...config.queuePgSQL, enabled: v })}
          help="Enable PostgreSQL for queue persistence"
          disabled={disabled}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
          <TextField
            label="JDBC URL"
            value={config.queuePgSQL?.jdbcUrl ?? ''}
            onChange={(v) => update('queuePgSQL', { ...config.queuePgSQL, jdbcUrl: v })}
            help="PostgreSQL JDBC connection URL"
            placeholder="jdbc:postgresql://localhost:5432/robin"
            disabled={disabled}
          />
          <TextField
            label="Table name"
            value={config.queuePgSQL?.tableName ?? 'queue'}
            onChange={(v) => update('queuePgSQL', { ...config.queuePgSQL, tableName: v })}
            help="Queue table name"
            placeholder="queue"
            disabled={disabled}
          />
          <TextField
            label="Username"
            value={config.queuePgSQL?.username ?? ''}
            onChange={(v) => update('queuePgSQL', { ...config.queuePgSQL, username: v })}
            placeholder="robin"
            disabled={disabled}
          />
          <TextField
            label="Password"
            value={config.queuePgSQL?.password ?? ''}
            onChange={(v) => update('queuePgSQL', { ...config.queuePgSQL, password: v })}
            type="password"
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <div className="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
        <p className="text-sm text-blue-700 dark:text-blue-300">
          <strong>Note:</strong> Only one backend should be enabled at a time. Priority order: MapDB → Redis → MariaDB → PostgreSQL.
        </p>
      </div>
    </div>
  );
}
