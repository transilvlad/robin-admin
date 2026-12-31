/**
 * S3 storage configuration form (s3.json5).
 */

import { ConfigSection } from './ConfigSection';
import { NumberField, SelectField, TextField, ToggleField } from './ConfigField';
import type { S3Config } from '../../types/robin-config';

interface S3ConfigFormProps {
  config: Partial<S3Config>;
  onChange: (config: Partial<S3Config>) => void;
  baseConfig?: Partial<S3Config>;
  disabled?: boolean;
}

export function S3ConfigForm({ config, onChange, disabled }: S3ConfigFormProps) {
  const update = <K extends keyof S3Config>(key: K, value: S3Config[K]) => {
    onChange({ ...config, [key]: value });
  };

  const enabled = config.enabled ?? false;
  const mode = config.mode ?? 'async';

  return (
    <div className="space-y-4">
      <ConfigSection
        title="S3 storage"
        description="Keeps a copy of every received message as an object in an S3 compatible store"
        defaultExpanded
      >
        <div className="space-y-3">
          <ToggleField
            label="Enable S3 storage"
            value={enabled}
            onChange={(value) => update('enabled', value)}
            help="Mailbox delivery is not replaced: the copy is stored as well."
            disabled={disabled}
          />
          <SelectField
            label="Mode"
            value={mode}
            onChange={(value) => update('mode', value as S3Config['mode'])}
            options={[
              { value: 'async', label: 'Async - accept the message, store the copy from the queue' },
              { value: 'sync', label: 'Sync - store the copy while the message is received' },
            ]}
            help="Async keeps mail flowing while the store is down. Sync makes every message wait for the store."
            disabled={disabled}
          />
          <div className="grid gap-4 md:grid-cols-2">
            <ToggleField
              label="Inbound mail"
              value={config.inbound ?? true}
              onChange={(value) => update('inbound', value)}
              help="Store mail received from other servers."
              disabled={disabled}
            />
            <ToggleField
              label="Outbound mail"
              value={config.outbound ?? true}
              onChange={(value) => update('outbound', value)}
              help="Store mail submitted by authenticated users."
              disabled={disabled}
            />
          </div>
        </div>
      </ConfigSection>

      <ConfigSection title="Store" description="Where the objects go and the key that may write them" defaultExpanded={enabled}>
        <div className="grid gap-4 md:grid-cols-2">
          <TextField
            label="Endpoint"
            type="url"
            value={config.endpoint ?? ''}
            onChange={(value) => update('endpoint', value)}
            placeholder="http://object-store:3900"
            help="Base URL of the store. Empty uses Amazon S3 in the region below."
            disabled={disabled}
          />
          <TextField
            label="Region"
            value={config.region ?? ''}
            onChange={(value) => update('region', value)}
            placeholder="us-east-1"
            help="The region requests are signed for. Self-hosted stores name their own."
            disabled={disabled}
          />
          <TextField
            label="Bucket"
            value={config.bucket ?? ''}
            onChange={(value) => update('bucket', value)}
            placeholder="robin-mail"
            disabled={disabled}
          />
          <TextField
            label="Key prefix"
            value={config.keyPrefix ?? ''}
            onChange={(value) => update('keyPrefix', value)}
            placeholder="mail/"
            help="Put before every object key. Keys are <prefix><yyyy/MM/dd>/<session id>-<n>.eml."
            disabled={disabled}
          />
          <TextField
            label="Access key"
            value={config.accessKey ?? ''}
            onChange={(value) => update('accessKey', value)}
            placeholder="{$secret:S3_ACCESS_KEY}"
            help="A secret reference keeps the key out of the configuration."
            disabled={disabled}
          />
          <TextField
            label="Secret key"
            type="password"
            value={config.secretKey ?? ''}
            onChange={(value) => update('secretKey', value)}
            placeholder="{$secret:S3_SECRET_KEY}"
            help="Robin refuses to start when a referenced secret is missing."
            disabled={disabled}
          />
        </div>
        <div className="mt-4 space-y-3">
          <ToggleField
            label="Bucket in the path"
            value={config.pathStyle ?? (config.endpoint ?? '') !== ''}
            onChange={(value) => update('pathStyle', value)}
            help="On for most self-hosted stores. Off puts the bucket in the host name, as Amazon S3 expects."
            disabled={disabled}
          />
          <ToggleField
            label="Envelope metadata"
            value={config.envelopeMetadata ?? true}
            onChange={(value) => update('envelopeMetadata', value)}
            help="Store the sender, recipients and direction with each object."
            disabled={disabled}
          />
        </div>
      </ConfigSection>

      <ConfigSection title="Failure handling" description="What happens to a copy the store did not take" defaultExpanded={enabled}>
        <div className="grid gap-4 md:grid-cols-2">
          <NumberField
            label="Max retry count"
            value={config.maxRetryCount ?? 30}
            onChange={(value) => update('maxRetryCount', value)}
            min={0}
            help="Retries from the queue before the copy is given up."
            disabled={disabled}
          />
          <ToggleField
            label="Bounce when given up"
            value={config.bounce ?? false}
            onChange={(value) => update('bounce', value)}
            help="Tell the sender when a copy could not be stored. The mailbox delivery is not affected."
            disabled={disabled}
          />
          {mode === 'sync' && (
            <>
              <NumberField
                label="Attempts while the sender waits"
                value={config.inlineSaveMaxAttempts ?? 2}
                onChange={(value) => update('inlineSaveMaxAttempts', value)}
                min={1}
                disabled={disabled}
              />
              <NumberField
                label="Delay between attempts"
                value={config.inlineSaveRetryDelay ?? 3}
                onChange={(value) => update('inlineSaveRetryDelay', value)}
                suffix="sec"
                min={0}
                disabled={disabled}
              />
              <SelectField
                label="After the last attempt"
                value={config.failureBehaviour ?? 'retry'}
                onChange={(value) => update('failureBehaviour', value as S3Config['failureBehaviour'])}
                options={[
                  { value: 'retry', label: 'Retry later from the queue' },
                  { value: 'bounce', label: 'Bounce immediately' },
                ]}
                disabled={disabled}
              />
            </>
          )}
        </div>
      </ConfigSection>

      <ConfigSection title="Timeouts" description="Limits on each request to the store">
        <div className="grid gap-4 md:grid-cols-3">
          <NumberField
            label="Connect timeout"
            value={config.connectTimeoutSeconds ?? 10}
            onChange={(value) => update('connectTimeoutSeconds', value)}
            suffix="sec"
            min={1}
            disabled={disabled}
          />
          <NumberField
            label="Read timeout"
            value={config.readTimeoutSeconds ?? 30}
            onChange={(value) => update('readTimeoutSeconds', value)}
            suffix="sec"
            min={1}
            disabled={disabled}
          />
          <NumberField
            label="Write timeout"
            value={config.writeTimeoutSeconds ?? 60}
            onChange={(value) => update('writeTimeoutSeconds', value)}
            suffix="sec"
            min={1}
            disabled={disabled}
          />
        </div>
      </ConfigSection>
    </div>
  );
}
