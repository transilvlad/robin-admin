/**
 * External scanners configuration form (scanners.json5).
 */

import { Plus, Trash2 } from 'lucide-react';
import { ConfigSection } from './ConfigSection';
import { TextField, NumberField, ToggleField, SelectField } from './ConfigField';
import { ArrayEditor } from './ArrayEditor';
import { FAILURE_ACTION_OPTIONS } from './failureActions';
import { scannerConfigErrors } from './scannerValidation';
import type {
  FailureAction,
  ScannerAction,
  ScannerPolicyConfig,
  ScannerPolicyStep,
  ScannerRecommendation,
  ScannerStageConfig,
  ScannersConfig,
  ScannerVerdict,
} from '../../types/robin-config';

interface ScannersConfigFormProps {
  config: Partial<ScannersConfig>;
  onChange: (config: Partial<ScannersConfig>) => void;
  baseConfig?: Partial<ScannersConfig>;
  disabled?: boolean;
}

const MIB = 1024 * 1024;
const KIB = 1024;
const INHERIT = 'inherit';
const RECOMMENDATIONS: ScannerRecommendation[] = ['none', 'tag', 'hold', 'quarantine', 'defer', 'reject'];
const VERDICTS: ScannerVerdict[] = ['no_finding', 'suspicious', 'malicious'];
const ACTION_OPTIONS = [
  { value: INHERIT, label: 'Default' },
  { value: 'none', label: 'None' },
  { value: 'tag', label: 'Tag' },
  { value: 'defer', label: 'Defer' },
  { value: 'reject', label: 'Reject' },
];
const INHERIT_FAILURE_OPTIONS = [{ value: INHERIT, label: 'Policy default' }, ...FAILURE_ACTION_OPTIONS];

// Robin refuses unknown or blank optional fields, so unset values are removed rather than emptied.
function withOptional<T extends object, K extends keyof T>(obj: T, key: K, value: T[K] | undefined): T {
  const next = { ...obj };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

function ItemCard({ title, onDelete, disabled, children }: {
  title: string;
  onDelete: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="border border-gray-200 dark:border-robin-gray-700 rounded-lg">
      <div className="flex items-center gap-2 p-3 bg-gray-50 dark:bg-robin-gray-900">
        <span className="font-medium flex-1">{title}</span>
        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          aria-label={`Remove ${title}`}
          className="p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-sm"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
      <div className="p-4 space-y-4">{children}</div>
    </div>
  );
}

function AddButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-2 px-4 py-2 text-robin-orange hover:bg-robin-orange/10 rounded-lg transition-colors"
    >
      <Plus className="w-4 h-4" />
      {label}
    </button>
  );
}

function StageEditor({ stage, onChange, onDelete, disabled }: {
  stage: ScannerStageConfig;
  onChange: (stage: ScannerStageConfig) => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  return (
    <ItemCard title={stage.id || 'New stage'} onDelete={onDelete} disabled={disabled}>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <TextField label="Stage ID" value={stage.id} onChange={(v) => onChange({ ...stage, id: v })} required disabled={disabled} />
        <TextField
          label="URL"
          value={stage.url}
          onChange={(v) => onChange({ ...stage, url: v })}
          help="HTTPS prefix; Robin posts to /v1/scan beneath it"
          placeholder="https://scanner.example.net"
          type="url"
          required
          disabled={disabled}
        />
        <TextField
          label="Token"
          value={stage.token}
          onChange={(v) => onChange({ ...stage, token: v })}
          help="Bearer token; use a secret reference such as {$secret:SCANNER_TOKEN}"
          type="password"
          required
          disabled={disabled}
        />
        <NumberField
          label="Timeout"
          value={stage.timeoutSeconds ?? 30}
          onChange={(v) => onChange({ ...stage, timeoutSeconds: v })}
          help="Whole HTTP call, including the response body"
          suffix="sec"
          min={1}
          max={300}
          disabled={disabled}
        />
        <NumberField
          label="Retry after"
          value={stage.retrySeconds ?? 30}
          onChange={(v) => onChange({ ...stage, retrySeconds: v })}
          help="How long scans fail at once after the scanner stopped answering; 0 waits for every scan"
          suffix="sec"
          min={0}
          max={3600}
          disabled={disabled}
        />
        <NumberField
          label="Max message size"
          value={Math.round((stage.maxMessageBytes ?? 10 * MIB) / MIB)}
          onChange={(v) => onChange({ ...stage, maxMessageBytes: v * MIB })}
          help="Larger messages count as a scan failure"
          suffix="MiB"
          min={1}
          max={100}
          disabled={disabled}
        />
        <NumberField
          label="Max response size"
          value={Math.round((stage.maxResponseBytes ?? 64 * KIB) / KIB)}
          onChange={(v) => onChange({ ...stage, maxResponseBytes: v * KIB })}
          suffix="KiB"
          min={1}
          max={1024}
          disabled={disabled}
        />
        <TextField
          label="CA file"
          value={stage.caFile ?? ''}
          onChange={(v) => onChange(withOptional(stage, 'caFile', v.trim() ? v : undefined))}
          help="Optional PEM file in Robin's container; the scanner's certificate must then come from it"
          placeholder="/run/secrets/module_tls_ca"
          disabled={disabled}
        />
      </div>
    </ItemCard>
  );
}

function StepEditor({ step, stageIds, onChange, onDelete, disabled }: {
  step: ScannerPolicyStep;
  stageIds: string[];
  onChange: (step: ScannerPolicyStep) => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  const options = (stageIds.includes(step.stage) ? stageIds : [step.stage, ...stageIds]).map((id) => ({ value: id, label: id }));
  const continueOn = step.continueOn ?? ['no_finding'];
  const toggleVerdict = (verdict: ScannerVerdict, on: boolean) =>
    onChange({ ...step, continueOn: on ? [...continueOn, verdict] : continueOn.filter((v) => v !== verdict) });

  return (
    <ItemCard title={step.stage || 'New step'} onDelete={onDelete} disabled={disabled}>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <SelectField label="Stage" value={step.stage} onChange={(v) => onChange({ ...step, stage: v })} options={options} disabled={disabled} />
        <TextField
          label="Profile"
          value={step.profile ?? ''}
          onChange={(v) => onChange(withOptional(step, 'profile', v.trim() ? v : undefined))}
          help="Optional scanner profile identifier"
          disabled={disabled}
        />
        <SelectField
          label="On failure"
          value={step.onFailure ?? INHERIT}
          onChange={(v) => onChange(withOptional(step, 'onFailure', v === INHERIT ? undefined : (v as FailureAction)))}
          options={INHERIT_FAILURE_OPTIONS}
          disabled={disabled}
        />
        <SelectField
          label="On inconclusive"
          value={step.onInconclusive ?? INHERIT}
          onChange={(v) => onChange(withOptional(step, 'onInconclusive', v === INHERIT ? undefined : (v as FailureAction)))}
          options={INHERIT_FAILURE_OPTIONS}
          disabled={disabled}
        />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {VERDICTS.map((verdict) => (
          <ToggleField
            key={verdict}
            label={`Continue on ${verdict.replace('_', ' ')}`}
            value={continueOn.includes(verdict)}
            onChange={(on) => toggleVerdict(verdict, on)}
            disabled={disabled}
          />
        ))}
        <ToggleField
          label="Share previous results"
          value={step.sharePreviousResults ?? false}
          onChange={(v) => onChange({ ...step, sharePreviousResults: v })}
          help="Disclose earlier stage results to this scanner"
          disabled={disabled}
        />
        <ToggleField
          label="Required"
          value={step.required ?? false}
          onChange={(v) => onChange({ ...step, required: v })}
          help="Run even when an earlier non-terminal finding would stop the chain"
          disabled={disabled}
        />
      </div>
    </ItemCard>
  );
}

function PolicyEditor({ policy, stageIds, onChange, onDelete, disabled }: {
  policy: ScannerPolicyConfig;
  stageIds: string[];
  onChange: (policy: ScannerPolicyConfig) => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  const steps = policy.stages ?? [];
  const setSteps = (next: ScannerPolicyStep[]) => onChange({ ...policy, stages: next });
  const setAction = (recommendation: ScannerRecommendation, value: string) => {
    const actions = withOptional(policy.actions ?? {}, recommendation, value === INHERIT ? undefined : (value as ScannerAction));
    onChange(withOptional(policy, 'actions', Object.keys(actions).length ? actions : undefined));
  };

  return (
    <ItemCard title={policy.id || 'New policy'} onDelete={onDelete} disabled={disabled}>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <TextField label="Policy ID" value={policy.id} onChange={(v) => onChange({ ...policy, id: v })} required disabled={disabled} />
        <SelectField
          label="Direction"
          value={policy.direction ?? 'both'}
          onChange={(v) => onChange({ ...policy, direction: v as ScannerPolicyConfig['direction'] })}
          options={[
            { value: 'both', label: 'Both' },
            { value: 'inbound', label: 'Inbound' },
            { value: 'outbound', label: 'Outbound' },
          ]}
          disabled={disabled}
        />
        <SelectField
          label="Mode"
          value={policy.mode ?? 'enforce'}
          onChange={(v) => onChange({ ...policy, mode: v as ScannerPolicyConfig['mode'] })}
          options={[
            { value: 'enforce', label: 'Enforce' },
            { value: 'observe', label: 'Observe - record only' },
          ]}
          disabled={disabled}
        />
        <SelectField
          label="On failure"
          value={policy.onFailure ?? 'defer'}
          onChange={(v) => onChange({ ...policy, onFailure: v as FailureAction })}
          options={FAILURE_ACTION_OPTIONS}
          disabled={disabled}
        />
        <SelectField
          label="On inconclusive"
          value={policy.onInconclusive ?? 'defer'}
          onChange={(v) => onChange({ ...policy, onInconclusive: v as FailureAction })}
          options={FAILURE_ACTION_OPTIONS}
          disabled={disabled}
        />
      </div>
      <ArrayEditor
        label="Recipient domains"
        value={policy.recipientDomains ?? []}
        onChange={(v) => onChange({ ...policy, recipientDomains: v })}
        help="Lowercase exact domains, or * for any; first matching policy wins"
        placeholder="example.org"
        disabled={disabled}
      />
      <ArrayEditor
        label="Allowed headers"
        value={policy.allowedHeaders ?? []}
        onChange={(v) => onChange(withOptional(policy, 'allowedHeaders', v.length ? v : undefined))}
        help="X-Scanner- headers scanners may add; existing copies are always stripped in enforce mode"
        placeholder="X-Scanner-Result"
        disabled={disabled}
      />
      <div>
        <p className="text-sm font-medium mb-2">Recommendation actions</p>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          {RECOMMENDATIONS.map((recommendation) => (
            <SelectField
              key={recommendation}
              label={recommendation}
              value={policy.actions?.[recommendation] ?? INHERIT}
              onChange={(v) => setAction(recommendation, v)}
              options={ACTION_OPTIONS}
              help={recommendation === 'hold' || recommendation === 'quarantine' ? 'Unmapped counts as a failure' : undefined}
              disabled={disabled}
            />
          ))}
        </div>
      </div>
      <div className="space-y-3">
        <p className="text-sm font-medium">Stage chain</p>
        {steps.map((step, index) => (
          <StepEditor
            key={index}
            step={step}
            stageIds={stageIds}
            onChange={(s) => setSteps(steps.map((old, i) => (i === index ? s : old)))}
            onDelete={() => setSteps(steps.filter((_, i) => i !== index))}
            disabled={disabled}
          />
        ))}
        <AddButton
          label="Add step"
          onClick={() => setSteps([...steps, { stage: stageIds.find((id) => !steps.some((s) => s.stage === id)) ?? '' }])}
          disabled={disabled || stageIds.length === 0}
        />
      </div>
    </ItemCard>
  );
}

export function ScannersConfigForm({ config, onChange, disabled }: ScannersConfigFormProps) {
  const stages = config.stages ?? [];
  const policies = config.policies ?? [];
  const stageIds = stages.map((s) => s.id).filter(Boolean);
  const errors = scannerConfigErrors(config);

  const setStages = (next: ScannerStageConfig[]) => onChange({ ...config, stages: next });
  const setPolicies = (next: ScannerPolicyConfig[]) => onChange({ ...config, policies: next });

  return (
    <div className="space-y-4">
      <ConfigSection title="External scanners" description="HTTP scanner chain run after Rspamd and ClamAV, before acceptance">
        <ToggleField
          label="Enabled"
          value={config.enabled ?? false}
          onChange={(v) => onChange({ ...config, enabled: v })}
          help="Only configure scanners authorized to receive complete messages"
          disabled={disabled}
        />
        {errors.length > 0 && (
          <div role="alert" className="mt-4 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-sm text-red-700 dark:text-red-300">
            <p className="font-medium">Robin will refuse this configuration:</p>
            <ul className="list-disc ml-5 mt-1">
              {errors.map((error) => <li key={error}>{error}</li>)}
            </ul>
          </div>
        )}
      </ConfigSection>

      <ConfigSection title="Stages" description="Scanner endpoints">
        <div className="space-y-4">
          {stages.map((stage, index) => (
            <StageEditor
              key={index}
              stage={stage}
              onChange={(s) => setStages(stages.map((old, i) => (i === index ? s : old)))}
              onDelete={() => setStages(stages.filter((_, i) => i !== index))}
              disabled={disabled}
            />
          ))}
          <AddButton label="Add stage" onClick={() => setStages([...stages, { id: '', url: '', token: '' }])} disabled={disabled} />
        </div>
      </ConfigSection>

      <ConfigSection title="Policies" description="Matched in order by direction and recipient domain">
        <div className="space-y-4">
          {policies.map((policy, index) => (
            <PolicyEditor
              key={index}
              policy={policy}
              stageIds={stageIds}
              onChange={(p) => setPolicies(policies.map((old, i) => (i === index ? p : old)))}
              onDelete={() => setPolicies(policies.filter((_, i) => i !== index))}
              disabled={disabled}
            />
          ))}
          <AddButton
            label="Add policy"
            onClick={() => setPolicies([...policies, { id: '', recipientDomains: ['*'], stages: [] }])}
            disabled={disabled}
          />
        </div>
      </ConfigSection>
    </div>
  );
}
