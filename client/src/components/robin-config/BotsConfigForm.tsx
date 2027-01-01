/**
 * Bots configuration form (bots.json5).
 */

import { useState } from 'react';
import { Plus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import { ConfigSection } from './ConfigSection';
import { TextField, NumberField, ToggleField, SelectField } from './ConfigField';
import { ArrayEditor, KeyValueEditor } from './ArrayEditor';
import type {
  BotAuthType,
  BotDefinition,
  BotRetryConfig,
  BotsConfig,
  EmailAnalysisBotOptions,
} from '../../types/robin-config';

interface BotsConfigFormProps {
  config: Partial<BotsConfig>;
  onChange: (config: Partial<BotsConfig>) => void;
  baseConfig?: Partial<BotsConfig>;
  disabled?: boolean;
}

const REPORT_BOTS = new Set(['dmarc', 'tlsrpt', 'forensic']);
const LEARN_BOTS = new Set(['learnspam', 'learnham']);
const REPLY_BOTS = new Set(['session', 'email']);

/**
 * The bot as another type. Only what the new type uses for the same thing goes
 * with it: an endpoint and its sign-in are another service's between report and
 * learning bots, and would otherwise be saved, unseen, with a bot that shows none.
 */
function withBotName(bot: BotDefinition, botName: string): BotDefinition {
  if (botName === bot.botName) return bot;
  const sameKind = [REPORT_BOTS, LEARN_BOTS].some((kind) => kind.has(bot.botName) && kind.has(botName));
  if (sameKind) return { ...bot, botName };
  const next: BotDefinition = {
    addressPattern: bot.addressPattern,
    allowedIps: bot.allowedIps,
    allowedTokens: bot.allowedTokens,
    botName,
  };
  if (REPLY_BOTS.has(bot.botName) && REPLY_BOTS.has(botName) && bot.replyToEnvelope !== undefined) {
    next.replyToEnvelope = bot.replyToEnvelope;
  }
  return next;
}

/** The bot signing in another way: the value entered for the way before is not one for this. */
function withAuthType(bot: BotDefinition, authType: BotAuthType): BotDefinition {
  if (authType === (bot.authType ?? 'none')) return bot;
  const next = { ...bot, authType };
  delete next.authValue;
  return next;
}

type CheckKey = { [K in keyof EmailAnalysisBotOptions]-?: EmailAnalysisBotOptions[K] extends boolean | undefined ? K : never }[keyof EmailAnalysisBotOptions];

const EMAIL_CHECKS: { key: CheckKey; label: string; defaultValue: boolean }[] = [
  { key: 'rdnsCheckEnabled', label: 'rDNS / FCrDNS', defaultValue: true },
  { key: 'spfCheckEnabled', label: 'SPF', defaultValue: true },
  { key: 'dkimCheckEnabled', label: 'DKIM', defaultValue: true },
  { key: 'dmarcCheckEnabled', label: 'DMARC', defaultValue: true },
  { key: 'authenticationResultsCheckEnabled', label: 'Authentication-Results', defaultValue: true },
  { key: 'arcDkim2AdvisoryEnabled', label: 'ARC / DKIM2 advisory', defaultValue: true },
  { key: 'eaiCheckEnabled', label: 'Internationalized email (EAI)', defaultValue: true },
  { key: 'requireTlsCheckEnabled', label: 'REQUIRETLS', defaultValue: true },
  { key: 'mxRblCheckEnabled', label: 'MX blocklists', defaultValue: true },
  { key: 'mxPtrCheckEnabled', label: 'MX PTR records', defaultValue: false },
  { key: 'mtaStsCheckEnabled', label: 'MTA-STS', defaultValue: true },
  { key: 'daneCheckEnabled', label: 'DANE', defaultValue: true },
  { key: 'certStrengthCheckEnabled', label: 'Certificate strength', defaultValue: true },
  { key: 'bimiCheckEnabled', label: 'BIMI', defaultValue: false },
  { key: 'spamAnalysisEnabled', label: 'Rspamd spam analysis', defaultValue: true },
];

const DEFAULT_RBL_PROVIDERS = ['zen.spamhaus.org', 'bl.spamcop.net', 'b.barracudacentral.org', 'dnsbl.sorbs.net'];
const DEFAULT_DBL_PROVIDERS = ['dbl.spamhaus.org', 'multi.surbl.org', 'dbl.nordspam.com'];
const DEFAULT_ROLE_ALIASES = ['postmaster', 'abuse'];

function EmailAnalysisOptions({
  bot,
  onChange,
  disabled,
}: {
  bot: BotDefinition;
  onChange: (bot: BotDefinition) => void;
  disabled?: boolean;
}) {
  const update = <K extends keyof EmailAnalysisBotOptions>(key: K, value: EmailAnalysisBotOptions[K]) => {
    onChange({ ...bot, [key]: value });
  };

  return (
    <div className="space-y-4 border-t border-gray-200 dark:border-robin-gray-700 pt-4">
      <p className="text-sm font-medium">Analysis checks</p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {EMAIL_CHECKS.map((check) => (
          <ToggleField
            key={check.key}
            label={check.label}
            value={bot[check.key] ?? check.defaultValue}
            onChange={(v) => update(check.key, v)}
            disabled={disabled}
          />
        ))}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ToggleField
          label="IP blocklists (DNSBL)"
          value={bot.rblCheckEnabled ?? true}
          onChange={(v) => update('rblCheckEnabled', v)}
          disabled={disabled}
        />
        <NumberField
          label="DNSBL timeout"
          value={bot.rblTimeoutSeconds ?? 5}
          onChange={(v) => update('rblTimeoutSeconds', v)}
          suffix="sec"
          min={1}
          disabled={disabled}
        />
      </div>
      {(bot.rblCheckEnabled ?? true) && (
        <ArrayEditor
          label="DNSBL providers"
          value={bot.rblProviders ?? DEFAULT_RBL_PROVIDERS}
          onChange={(v) => update('rblProviders', v)}
          placeholder="zen.spamhaus.org"
          disabled={disabled}
        />
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ToggleField
          label="Domain blocklists (DBL)"
          value={bot.dblCheckEnabled ?? true}
          onChange={(v) => update('dblCheckEnabled', v)}
          disabled={disabled}
        />
        <NumberField
          label="DBL timeout"
          value={bot.dblTimeoutSeconds ?? 5}
          onChange={(v) => update('dblTimeoutSeconds', v)}
          suffix="sec"
          min={1}
          disabled={disabled}
        />
      </div>
      {(bot.dblCheckEnabled ?? true) && (
        <ArrayEditor
          label="DBL providers"
          value={bot.dblProviders ?? DEFAULT_DBL_PROVIDERS}
          onChange={(v) => update('dblProviders', v)}
          placeholder="dbl.spamhaus.org"
          disabled={disabled}
        />
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ToggleField
          label="MX records"
          value={bot.mxCheckEnabled ?? true}
          onChange={(v) => update('mxCheckEnabled', v)}
          disabled={disabled}
        />
        <ToggleField
          label="Recipient probe"
          value={bot.recipientProbeEnabled ?? true}
          onChange={(v) => update('recipientProbeEnabled', v)}
          help="SMTP envelope probes against each MX without sending DATA"
          disabled={disabled}
        />
      </div>
      {(bot.recipientProbeEnabled ?? true) && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <NumberField
              label="Probe timeout"
              value={bot.recipientProbeTimeoutSeconds ?? 10}
              onChange={(v) => update('recipientProbeTimeoutSeconds', v)}
              suffix="sec"
              min={1}
              disabled={disabled}
            />
            <TextField
              label="Probe EHLO name"
              value={bot.probeEhloName ?? 'robin-analysis.local'}
              onChange={(v) => update('probeEhloName', v)}
              disabled={disabled}
            />
            <TextField
              label="Probe MAIL FROM"
              value={bot.probeMailFrom ?? ''}
              onChange={(v) => update('probeMailFrom', v)}
              help="Empty uses the null sender"
              disabled={disabled}
            />
          </div>
          <ArrayEditor
            label="Role aliases"
            value={bot.roleAliases ?? DEFAULT_ROLE_ALIASES}
            onChange={(v) => update('roleAliases', v)}
            help="Administrative mailboxes probed for each domain"
            placeholder="postmaster"
            disabled={disabled}
          />
        </>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ToggleField
          label="Port / TLS checks"
          value={bot.portCheckEnabled ?? true}
          onChange={(v) => update('portCheckEnabled', v)}
          disabled={disabled}
        />
        <NumberField
          label="Port check timeout"
          value={bot.portCheckTimeoutSeconds ?? 10}
          onChange={(v) => update('portCheckTimeoutSeconds', v)}
          suffix="sec"
          min={1}
          disabled={disabled}
        />
      </div>
      {(bot.portCheckEnabled ?? true) && (
        <ArrayEditor
          label="Ports"
          value={(bot.portCheckPorts ?? [25]).map(String)}
          onChange={(v) => update('portCheckPorts', v.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536))}
          help="Port 25 is the delivery port; add submission ports only for site-specific audits"
          placeholder="25"
          disabled={disabled}
        />
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <ToggleField
          label="SOA check"
          value={bot.soaCheckEnabled ?? true}
          onChange={(v) => update('soaCheckEnabled', v)}
          disabled={disabled}
        />
        <NumberField
          label="SOA timeout"
          value={bot.soaCheckTimeoutSeconds ?? 5}
          onChange={(v) => update('soaCheckTimeoutSeconds', v)}
          suffix="sec"
          min={1}
          disabled={disabled}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <ToggleField
          label="Domain age"
          value={bot.domainAgeCheckEnabled ?? false}
          onChange={(v) => update('domainAgeCheckEnabled', v)}
          help="Uses external RDAP lookups"
          disabled={disabled}
        />
        <NumberField
          label="Domain age timeout"
          value={bot.domainAgeTimeoutSeconds ?? 5}
          onChange={(v) => update('domainAgeTimeoutSeconds', v)}
          suffix="sec"
          min={1}
          disabled={disabled}
        />
        <NumberField
          label="New domain warning"
          value={bot.newDomainWarnDays ?? 30}
          onChange={(v) => update('newDomainWarnDays', v)}
          suffix="days"
          min={1}
          disabled={disabled}
        />
      </div>
    </div>
  );
}

function ReportRetrySection({
  retry,
  onChange,
  disabled,
}: {
  retry: BotRetryConfig;
  onChange: (retry: BotRetryConfig) => void;
  disabled?: boolean;
}) {
  const update = (patch: Partial<BotRetryConfig>) => onChange({ ...retry, ...patch });

  return (
    <ConfigSection
      title="Report endpoint retries"
      description="Failed DMARC, TLSRPT and forensic deliveries are spooled to disk and retried"
      defaultExpanded={false}
    >
      <ToggleField
        label="Enabled"
        value={retry.enabled ?? true}
        onChange={(v) => update({ enabled: v })}
        help="Keep and retry reports after connection errors, timeouts, HTTP 408, 429 or 5xx"
        disabled={disabled}
      />
      {(retry.enabled ?? true) && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
          <NumberField label="Total retries" value={retry.totalRetries ?? 52} onChange={(v) => update({ totalRetries: v })} min={0} disabled={disabled} />
          <NumberField label="First wait" value={retry.firstWaitMinutes ?? 1} onChange={(v) => update({ firstWaitMinutes: v })} suffix="min" min={1} disabled={disabled} />
          <NumberField label="Growth factor" value={retry.growthFactor ?? 2} onChange={(v) => update({ growthFactor: v })} min={1} step={0.1} disabled={disabled} />
          <NumberField label="Max wait" value={retry.maxWaitSeconds ?? 1800} onChange={(v) => update({ maxWaitSeconds: v })} suffix="sec" min={1} disabled={disabled} />
          <NumberField label="Jitter fraction" value={retry.jitterFraction ?? 0.1} onChange={(v) => update({ jitterFraction: v })} min={0} max={1} step={0.05} disabled={disabled} />
          <NumberField
            label="Max age"
            value={retry.maxAgeSeconds ?? 86400}
            onChange={(v) => update({ maxAgeSeconds: v })}
            help="0 for no limit"
            suffix="sec"
            min={0}
            disabled={disabled}
          />
          <NumberField
            label="Max pending"
            value={retry.maxPending ?? 10000}
            onChange={(v) => update({ maxPending: v })}
            help="Reports allowed to wait on disk; further failures are dropped"
            min={1}
            disabled={disabled}
          />
          <NumberField label="Poll interval" value={retry.pollSeconds ?? 30} onChange={(v) => update({ pollSeconds: v })} suffix="sec" min={1} disabled={disabled} />
        </div>
      )}
    </ConfigSection>
  );
}

function BotEditor({
  bot,
  onChange,
  onDelete,
  disabled,
}: {
  bot: BotDefinition;
  onChange: (bot: BotDefinition) => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);

  const update = <K extends keyof BotDefinition>(key: K, value: BotDefinition[K]) => {
    onChange({ ...bot, [key]: value });
  };

  return (
    <div className="border border-gray-200 dark:border-robin-gray-700 rounded-lg overflow-hidden">
      <div className="flex items-center gap-2 p-3 bg-gray-50 dark:bg-robin-gray-900">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="text-gray-400 hover:text-gray-600"
        >
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        <span className="font-medium flex-1">{bot.botName || 'New Bot'}</span>
        <span className="text-xs text-gray-500 font-mono truncate max-w-xs">
          {bot.addressPattern || 'No pattern'}
        </span>
        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          className="p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-sm"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
      {expanded && (
        <div className="p-4 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <SelectField
              label="Bot name"
              value={bot.botName}
              onChange={(v) => onChange(withBotName(bot, v))}
              options={[
                { value: 'session', label: 'Session - SMTP session diagnostic info' },
                { value: 'email', label: 'Email - Comprehensive email security analysis' },
                { value: 'dmarc', label: 'DMARC - Extract and POST DMARC reports' },
                { value: 'tlsrpt', label: 'TLSRPT - Extract and POST TLS reports' },
                { value: 'forensic', label: 'Forensic - Extract and POST failure reports' },
                { value: 'learnspam', label: 'Learn spam - Train Rspamd with mail users report as spam' },
                { value: 'learnham', label: 'Learn ham - Train Rspamd with mail users report as not spam' },
              ]}
              help="Bot implementation to use"
              disabled={disabled}
            />
            <TextField
              label="Address pattern"
              value={bot.addressPattern}
              onChange={(v) => update('addressPattern', v)}
              help="Regex pattern to match bot addresses"
              placeholder="^robotSession(\+.+)?@example\.com$"
              disabled={disabled}
            />
          </div>

          <ArrayEditor
            label="Allowed IPs"
            value={bot.allowedIps}
            onChange={(v) => update('allowedIps', v)}
            help="IP addresses/CIDR blocks allowed to use this bot (empty = no IP auth)"
            placeholder="192.168.1.0/24"
            disabled={disabled}
          />

          <ArrayEditor
            label="Allowed tokens"
            value={bot.allowedTokens}
            onChange={(v) => update('allowedTokens', v)}
            help="Tokens extracted from address (e.g., bot+token@domain). Either IP or token must match."
            placeholder="secretToken123"
            disabled={disabled}
          />

          {(bot.botName === 'session' || bot.botName === 'email') && (
            <ToggleField
              label="Reply to envelope sender"
              value={bot.replyToEnvelope ?? false}
              onChange={(v) => update('replyToEnvelope', v)}
              help="Prefer MAIL FROM over Reply-To/From when choosing the reply address"
              disabled={disabled}
            />
          )}

          {bot.botName === 'email' && <EmailAnalysisOptions bot={bot} onChange={onChange} disabled={disabled} />}

          {REPORT_BOTS.has(bot.botName) && (
            <>
              <TextField
                label="Endpoint URL"
                value={bot.endpoint ?? ''}
                onChange={(v) => update('endpoint', v)}
                help="URL to POST parsed reports to"
                placeholder={`https://localhost/api/${bot.botName}/reports`}
                disabled={disabled}
              />
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <SelectField
                  label="Authentication"
                  value={bot.authType ?? 'none'}
                  onChange={(v) => onChange(withAuthType(bot, v as BotAuthType))}
                  options={[
                    { value: 'none', label: 'None' },
                    { value: 'basic', label: 'Basic' },
                    { value: 'bearer', label: 'Bearer token' },
                  ]}
                  disabled={disabled}
                />
                {(bot.authType ?? 'none') !== 'none' && (
                  <TextField
                    label="Authentication value"
                    value={bot.authValue ?? ''}
                    onChange={(v) => update('authValue', v)}
                    help={bot.authType === 'basic' ? 'username:password' : 'Bearer token'}
                    type="password"
                    disabled={disabled}
                  />
                )}
              </div>
              <ToggleField
                label="Insecure (Skip TLS Verification)"
                value={bot.insecure ?? false}
                onChange={(v) => update('insecure', v)}
                help="Skip TLS certificate verification (for self-signed certs)"
                disabled={disabled}
              />
              <KeyValueEditor
                label="Custom headers"
                value={bot.headers ?? {}}
                onChange={(v) => update('headers', v)}
                keyPlaceholder="Header-Name"
                valuePlaceholder="Header-Value"
                disabled={disabled}
              />
            </>
          )}

          {LEARN_BOTS.has(bot.botName) && (
            <>
              <TextField
                label="Learn endpoint URL"
                value={bot.endpoint ?? ''}
                onChange={(v) => update('endpoint', v)}
                help={`Robin posts each reported message to /${bot.botName} on it. Use Robin Admin's /api/rspamd/reports to keep the reports and list them under Rspamd training, or the Rspamd controller itself.`}
                placeholder="https://admin.example.com/api/rspamd/reports"
                disabled={disabled}
              />
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <SelectField
                  label="Sign-in"
                  value={bot.authType ?? 'none'}
                  onChange={(v) => onChange(withAuthType(bot, v as BotAuthType))}
                  options={[
                    { value: 'none', label: 'Rspamd controller password' },
                    { value: 'bearer', label: 'Bearer token (Robin Admin API key)' },
                    { value: 'basic', label: 'Basic (another service)' },
                  ]}
                  disabled={disabled}
                />
                <TextField
                  label={(bot.authType ?? 'none') === 'none' ? 'Controller password' : 'Sign-in value'}
                  value={bot.authValue ?? ''}
                  onChange={(v) => update('authValue', v)}
                  help={(bot.authType ?? 'none') === 'none'
                    ? 'Sent in the Password header. Rspamd asks for its enable password to learn, when one is set.'
                    : bot.authType === 'basic' ? 'username:password' : 'A key that may ingest reports'}
                  type="password"
                  disabled={disabled}
                />
              </div>
              <ToggleField
                label="Authenticated senders only"
                value={bot.requireAuth ?? true}
                onChange={(v) => update('requireAuth', v)}
                help="Answer only users who signed in to send the report. Off lets anyone allowed by IP or token train Rspamd."
                disabled={disabled}
              />
              <ToggleField
                label="Learn the report itself when nothing is attached"
                value={bot.wholeMessage ?? false}
                onChange={(v) => update('wholeMessage', v)}
                help="A mail forwarded inline carries the reporter's headers and wording. Leave off unless users cannot forward as attachment."
                disabled={disabled}
              />
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <NumberField
                  label="Most messages per report"
                  value={bot.maxMessages ?? 20}
                  onChange={(v) => update('maxMessages', v)}
                  min={1}
                  help="Attached messages learned from one report; the rest are left"
                  disabled={disabled}
                />
              </div>
              <ToggleField
                label="Insecure (Skip TLS Verification)"
                value={bot.insecure ?? false}
                onChange={(v) => update('insecure', v)}
                help="Skip TLS certificate verification (for self-signed certs)"
                disabled={disabled}
              />
              <KeyValueEditor
                label="Custom headers"
                value={bot.headers ?? {}}
                onChange={(v) => update('headers', v)}
                keyPlaceholder="Header-Name"
                valuePlaceholder="Header-Value"
                disabled={disabled}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function BotsConfigForm({ config, onChange, disabled }: BotsConfigFormProps) {
  const bots = config.bots ?? [];

  const updateBots = (newBots: BotDefinition[]) => {
    onChange({ ...config, bots: newBots });
  };

  const addBot = () => {
    updateBots([
      ...bots,
      {
        addressPattern: '^newBot(\\+.+)?@example\\.com$',
        allowedIps: ['127.0.0.1', '::1'],
        allowedTokens: [],
        botName: 'session',
      },
    ]);
  };

  const updateBot = (index: number, bot: BotDefinition) => {
    const newBots = [...bots];
    newBots[index] = bot;
    updateBots(newBots);
  };

  const deleteBot = (index: number) => {
    updateBots(bots.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-4">
      <ConfigSection title="Email bots" description="Automated email analysis and response bots">
        <div className="space-y-4">
          {bots.map((bot, index) => (
            <BotEditor
              key={index}
              bot={bot}
              onChange={(b) => updateBot(index, b)}
              onDelete={() => deleteBot(index)}
              disabled={disabled}
            />
          ))}
          <button
            type="button"
            onClick={addBot}
            disabled={disabled}
            className="flex items-center gap-2 px-4 py-2 text-robin-orange hover:bg-robin-orange/10 rounded-lg transition-colors"
          >
            <Plus className="w-4 h-4" />
            Add bot
          </button>
        </div>
      </ConfigSection>

      <ReportRetrySection
        retry={config.retry ?? {}}
        onChange={(retry) => onChange({ ...config, retry })}
        disabled={disabled}
      />

      <div className="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-lg space-y-2">
        <p className="text-sm font-medium text-blue-700 dark:text-blue-300">Available Bot Types:</p>
        <ul className="text-sm text-blue-600 dark:text-blue-400 space-y-1">
          <li><strong>session</strong> - Returns SMTP session diagnostic information</li>
          <li><strong>email</strong> - Comprehensive email analysis (DNSBL, rDNS, SPF, DKIM, DMARC, MX, DANE)</li>
          <li><strong>dmarc</strong> - Extracts DMARC reports from incoming emails and POSTs to endpoint</li>
          <li><strong>tlsrpt</strong> - Extracts TLS reports (RFC 8460) and POSTs to endpoint</li>
          <li><strong>forensic</strong> - Extracts forensic failure reports (RFC 6591) and POSTs to endpoint</li>
          <li><strong>learnspam</strong> - Trains Rspamd with the messages users attach to a report of spam</li>
          <li><strong>learnham</strong> - Trains Rspamd with the messages users attach to a report of mail wrongly marked spam</li>
        </ul>
      </div>
    </div>
  );
}
