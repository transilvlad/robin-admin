/**
 * Robin Configuration page with tabs for each config file.
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import {
  RefreshCw,
  Save,
  Server,
  ListOrdered,
  HardDrive,
  ArrowRightLeft,
  Key,
  Shield,
  ShieldAlert,
  ScanSearch,
  Bot,
  Webhook,
  CheckCircle,
  XCircle,
  Trash2,
  Globe,
  BarChart3,
  Gauge,
  AlertTriangle,
  Archive,
  Layers,
  Send,
  Settings,
  Copy,
  GitCompare,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { ApiError, clamavApi, robinConfigApi } from '../api/client';
import { PageHeader } from '../components/ui/PageHeader';
import { Spinner } from '../components/ui/Spinner';
import { appIcons } from '../constants/appIcons';
import { ServerConfigForm } from '../components/robin-config/ServerConfigForm';
import { QueueConfigForm } from '../components/robin-config/QueueConfigForm';
import { StorageConfigForm } from '../components/robin-config/StorageConfigForm';
import { RelayConfigForm } from '../components/robin-config/RelayConfigForm';
import { DovecotConfigForm } from '../components/robin-config/DovecotConfigForm';
import { ClamavConfigForm } from '../components/robin-config/ClamavConfigForm';
import { RspamdConfigForm } from '../components/robin-config/RspamdConfigForm';
import { BotsConfigForm } from '../components/robin-config/BotsConfigForm';
import { WebhooksConfigForm } from '../components/robin-config/WebhooksConfigForm';
import { ScannersConfigForm } from '../components/robin-config/ScannersConfigForm';
import { WhitelistConfigForm } from '../components/robin-config/WhitelistConfigForm';
import { BlocklistConfigForm } from '../components/robin-config/BlocklistConfigForm';
import { BlackholeConfigForm } from '../components/robin-config/BlackholeConfigForm';
import { GeoIpConfigForm } from '../components/robin-config/GeoIpConfigForm';
import { PrometheusConfigForm } from '../components/robin-config/PrometheusConfigForm';
import { DistributedRateConfigForm } from '../components/robin-config/DistributedRateConfigForm';
import ClientConfigForm from '../components/robin-config/ClientConfigForm';
import PropertiesConfigForm from '../components/robin-config/PropertiesConfigForm';
import { ProxyConfigForm } from '../components/robin-config/ProxyConfigForm';
import { StalwartConfigForm } from '../components/robin-config/StalwartConfigForm';
import { S3ConfigForm } from '../components/robin-config/S3ConfigForm';
import { UsersConfigForm } from '../components/robin-config/UsersConfigForm';
import { VaultConfigForm } from '../components/robin-config/VaultConfigForm';
import { JsonConfigForm } from '../components/robin-config/JsonConfigForm';
import { useConfirm } from '../context/ConfirmContext';
import { useServices } from '../context/ServiceContext';
import type { ClamavConfigState } from '../types';
import { largestMessageSizeLimit, withOverride } from '../utils/clamavStreamLimit';
import type { ConfigFileInfo, ConfigFileData, RobinConfigSync } from '../types/robin-config';

// Icon mapping for config files
const ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  'server.json5': Server,
  'queue.json5': ListOrdered,
  'storage.json5': HardDrive,
  's3.json5': Archive,
  'relay.json5': ArrowRightLeft,
  'dovecot.json5': Key,
  'client.json5': Send,
  'properties.json5': Settings,
  'clamav.json5': Shield,
  'rspamd.json5': ShieldAlert,
  'bots.json5': Bot,
  'webhooks.json5': Webhook,
  'scanners.json5': ScanSearch,
  'whitelist.json5': CheckCircle,
  'blocklist.json5': XCircle,
  'blackhole.json5': Trash2,
  'geoip.json5': Globe,
  'prometheus.json5': BarChart3,
  'distributed-rate.json5': Gauge,
  'vault.json5': Shield,
};

// Config file labels
const LABELS: Record<string, string> = {
  'server.json5': 'Server',
  'queue.json5': 'Queue',
  'storage.json5': 'Storage',
  's3.json5': 'S3 storage',
  'relay.json5': 'Relay',
  'dovecot.json5': 'Dovecot',
  'clamav.json5': 'ClamAV',
  'rspamd.json5': 'Rspamd',
  'bots.json5': 'Bots',
  'webhooks.json5': 'Webhooks',
  'scanners.json5': 'Scanners',
  'whitelist.json5': 'Whitelist',
  'blocklist.json5': 'Blocklist',
  'blackhole.json5': 'Blackhole',
  'geoip.json5': 'GeoIP',
  'prometheus.json5': 'Prometheus',
  'distributed-rate.json5': 'Distributed rate',
  'properties.json5': 'Properties',
  'client.json5': 'Client',
  'routes.json5': 'Routes',
  'scenarios.json5': 'Scenarios',
  'users.json5': 'Users',
  'vault.json5': 'Vault',
  'proxy.json5': 'Proxy',
  'stalwart.json5': 'Stalwart',
};

// Robin also lists the files it had no reason to write.
const BENIGN_SKIP = /\((?:no change|excluded)\)$/;

/** The stored files and override settings that Robin did not take over. */
function SyncProblems({ sync }: { sync?: RobinConfigSync }) {
  const skipped = (sync?.skippedFiles ?? []).filter((entry) => !BENIGN_SKIP.test(entry));
  const ignored = Object.entries(sync?.ignoredOverrides ?? {}).filter(([, paths]) => paths.length > 0);
  if (skipped.length === 0 && ignored.length === 0) return null;
  return (
    <div role="alert" className="mb-6 rounded-lg bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
      {skipped.length > 0 && (
        <>
          <p className="font-medium">Robin did not take over these files:</p>
          <ul className="mb-2 list-disc pl-5">{skipped.map((entry) => <li key={entry}>{entry}</li>)}</ul>
        </>
      )}
      {ignored.length > 0 && (
        <>
          <p className="font-medium">Robin ignores these override settings:</p>
          <ul className="list-disc pl-5">{ignored.map(([file, paths]) => <li key={file}>{file}: {paths.join(', ')}</li>)}</ul>
        </>
      )}
    </div>
  );
}

export function RobinConfigPage() {
  const confirm = useConfirm();
  const { clamavServices, robinServices = [] } = useServices();
  const [files, setFiles] = useState<ConfigFileInfo[]>([]);
  const [serverIds, setServerIds] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [selectedServerId, setSelectedServerId] = useState('default');
  const [configData, setConfigData] = useState<ConfigFileData | null>(null);
  const [editedConfig, setEditedConfig] = useState<Record<string, unknown> | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingConfig, setIsLoadingConfig] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [reloadServiceId, setReloadServiceId] = useState('default');
  const [applyState, setApplyState] = useState<'unknown' | 'saved' | 'applied' | 'restart-needed'>('unknown');
  const [runtimeStatus, setRuntimeStatus] = useState<Record<string, unknown> | null>(null);
  const [isCheckingRuntime, setIsCheckingRuntime] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [hasChanges, setHasChanges] = useState(false);
  const [syncResult, setSyncResult] = useState<RobinConfigSync>();
  const [isTextInvalid, setIsTextInvalid] = useState(false);
  // Set when a save was refused because the stored file is newer than the one edited.
  const [hasConflict, setHasConflict] = useState(false);
  const [showSaveAsModal, setShowSaveAsModal] = useState(false);
  const [newServerId, setNewServerId] = useState('');
  const [clamavLink, setClamavLink] = useState<string | null>(null);
  const [loadedClamavLink, setLoadedClamavLink] = useState<string | null>(null);
  const [clamavLinkInherited, setClamavLinkInherited] = useState(false);
  const [linkedClamavConfig, setLinkedClamavConfig] = useState<ClamavConfigState | null>(null);
  const [messageSizeLimit, setMessageSizeLimit] = useState<number | null>(null);
  // Counts ClamAV link requests, and selection changes, so a slow answer is
  // not applied to another file or server.
  const clamavLinkRequest = useRef(0);
  const selection = `${selectedServerId}/${selectedFile}`;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const configRequest = useRef(0);

  useEffect(() => {
    if (!hasChanges) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasChanges]);

  // Fetch files list and server IDs
  const fetchFiles = useCallback(async () => {
    setError('');
    try {
      const [filesRes, serverIdsRes] = await Promise.all([
        robinConfigApi.getFiles(),
        robinConfigApi.getServerIds(),
      ]);
      setFiles(filesRes.data ?? []);
      setServerIds(serverIdsRes.data ?? []);

      // Select the first file only if none is selected yet — done via a
      // functional update so this callback doesn't depend on selectedFile
      // (which would recreate it and fire a redundant second fetch on load,
      // and reset the selection on manual Refresh).
      const list = filesRes.data;
      if (list?.length) {
        const preferred = list.find((file) => file.fileName === 'server.json5')?.fileName ?? list[0].fileName;
        setSelectedFile((current) => current ?? preferred);
      }
    } catch (err) {
      setError('Failed to load configuration files');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFiles();
  }, [fetchFiles]);

  // Fetch specific config file
  const fetchConfig = useCallback(async () => {
    // A save that ends after the selection moved on must not load its own file here.
    if (!selectedFile || selectionRef.current !== `${selectedServerId}/${selectedFile}`) return;

    const request = ++configRequest.current;
    setIsLoadingConfig(true);
    setError('');
    // Another file's content must not stay behind to be saved under this name.
    setConfigData(null);
    setEditedConfig(null);
    setHasChanges(false);
    setIsTextInvalid(false);
    setHasConflict(false);
    try {
      const [response, clamavLinkResponse] = await Promise.all([
        robinConfigApi.getFile(selectedFile, selectedServerId),
        selectedFile === 'clamav.json5'
          ? robinConfigApi.getClamavLink(selectedServerId)
          : Promise.resolve(null),
      ]);
      if (request !== configRequest.current) return;
      setConfigData(response.data ?? null);
      
      // For non-default server, merge base with override for editing
      if (selectedServerId !== 'default' && response.data?.override) {
        setEditedConfig({ ...response.data.base.config, ...response.data.override.config });
      } else {
        setEditedConfig(response.data?.base.config ?? null);
      }

      if (clamavLinkResponse?.data) {
        setClamavLink(clamavLinkResponse.data.serviceId);
        setLoadedClamavLink(clamavLinkResponse.data.serviceId);
        setClamavLinkInherited(clamavLinkResponse.data.inherited);
      } else {
        setClamavLink(null);
        setLoadedClamavLink(null);
        setClamavLinkInherited(false);
        setLinkedClamavConfig(null);
      }
    } catch (err) {
      if (request === configRequest.current) setError('Failed to load configuration');
    } finally {
      if (request === configRequest.current) setIsLoadingConfig(false);
    }
  }, [selectedFile, selectedServerId]);

  useEffect(() => {
    fetchConfig();
  }, [fetchConfig]);

  useEffect(() => {
    clamavLinkRequest.current += 1;
  }, [selectedFile, selectedServerId]);

  // The ClamAV page warns when the linked clamd cannot take this Robin's
  // largest message, so it needs Robin's listener limits.
  useEffect(() => {
    setMessageSizeLimit(null);
    if (selectedFile !== 'clamav.json5') {
      return;
    }

    let cancelled = false;
    robinConfigApi.getFile('server.json5', selectedServerId)
      .then((response) => {
        if (cancelled) return;
        const server = response.data;
        setMessageSizeLimit(server ? largestMessageSizeLimit(withOverride(server.base.config, server.override?.config)) : null);
      })
      .catch(() => {
        if (!cancelled) setMessageSizeLimit(null);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedFile, selectedServerId]);

  useEffect(() => {
    setLinkedClamavConfig(null);
    if (selectedFile !== 'clamav.json5' || !clamavLink) {
      return;
    }

    let cancelled = false;
    clamavApi.getConfig(clamavLink)
      .then((response) => {
        if (!cancelled) {
          setLinkedClamavConfig(response.data ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLinkedClamavConfig(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [clamavLink, selectedFile]);

  // Handle config change
  const handleConfigChange = (newConfig: Record<string, unknown>) => {
    setEditedConfig(newConfig);
    setHasChanges(true);
    setSuccess('');
  };

  const mayDiscardChanges = async () => !hasChanges
    || await confirm(`Discard the unsaved changes to ${LABELS[selectedFile ?? ''] ?? selectedFile}?`);

  const selectFile = async (fileName: string) => {
    if (fileName !== selectedFile && await mayDiscardChanges()) setSelectedFile(fileName);
  };

  const selectServer = async (serverId: string) => {
    if (serverId !== selectedServerId && await mayDiscardChanges()) setSelectedServerId(serverId);
  };

  // Save config
  const handleSave = async (overwrite = false) => {
    if (!selectedFile || !editedConfig || !configData) return;

    setIsSaving(true);
    setError('');
    setSuccess('');
    setHasConflict(false);

    try {
      // For non-default server, save only the override
      let configToSave = editedConfig;
      if (selectedServerId !== 'default') {
        // Extract only changed fields
        const overrideConfig: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(editedConfig)) {
          if (JSON.stringify(value) !== JSON.stringify(configData.base.config[key])) {
            overrideConfig[key] = value;
          }
        }
        configToSave = overrideConfig;
      }

      const loaded = selectedServerId === 'default' ? configData.base : configData.override;
      const saved = (await robinConfigApi.update(
        selectedServerId, selectedFile, configToSave, overwrite ? undefined : loaded?.sha256 ?? null,
      )).data;
      if (saved) {
        // Should a later step fail, the next save starts from this version.
        setConfigData(selectedServerId === 'default' ? { ...configData, base: saved } : { ...configData, override: saved });
      }
      if (selectedFile === 'clamav.json5' && clamavLink !== loadedClamavLink) {
        await robinConfigApi.setClamavLink(selectedServerId, clamavLink);
        setLoadedClamavLink(clamavLink);
        setClamavLinkInherited(false);
      }
      setSuccess('Configuration saved in the database; runtime application is not yet confirmed.');
      setApplyState('saved');
      setRuntimeStatus(null);
      setHasChanges(false);
      await fetchConfig(); // Refresh to get updated data
      await fetchFiles(); // Refresh server IDs list
    } catch (err) {
      setHasConflict(err instanceof ApiError && err.status === 409);
      setError(err instanceof ApiError ? err.message : 'Failed to save configuration');
    } finally {
      setIsSaving(false);
    }
  };

  // Save As - create new server override
  const handleSaveAs = async () => {
    if (!selectedFile || !editedConfig || !newServerId.trim()) return;

    const serverId = newServerId.trim();
    if (serverId === 'default') {
      setError('Cannot use "default" as server ID');
      return;
    }

    setIsSaving(true);
    setError('');
    setSuccess('');

    try {
      // Extract only changed fields from base
      const overrideConfig: Record<string, unknown> = {};
      const baseConfig = configData?.base.config || {};
      
      for (const [key, value] of Object.entries(editedConfig)) {
        if (JSON.stringify(value) !== JSON.stringify(baseConfig[key])) {
          overrideConfig[key] = value;
        }
      }

      if (Object.keys(overrideConfig).length === 0) {
        setError('No differences from base config to save');
        setIsSaving(false);
        return;
      }

      const existing = (await robinConfigApi.getFile(selectedFile, serverId)).data?.override;
      if (existing && !(await confirm(`Server "${serverId}" already has an override of this file. Replace it?`))) return;

      await robinConfigApi.update(serverId, selectedFile, overrideConfig, existing?.sha256 ?? null);
      if (selectedFile === 'clamav.json5' && clamavLink) {
        await robinConfigApi.setClamavLink(serverId, clamavLink);
      }
      setSuccess(`Override saved for server "${serverId}" with ${Object.keys(overrideConfig).length} field(s)`);
      setApplyState('saved');
      setRuntimeStatus(null);
      setShowSaveAsModal(false);
      setNewServerId('');
      setHasChanges(false);
      setSelectedServerId(serverId); // Switch to new server
      await fetchFiles(); // Refresh server IDs list
      await fetchConfig();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save configuration');
    } finally {
      setIsSaving(false);
    }
  };

  // Render config form based on file type
  const handleClamavLinkChange = async (serviceId: string | null) => {
    setError('');
    setClamavLink(serviceId);
    setHasChanges(true);
    setSuccess('');

    const request = ++clamavLinkRequest.current;
    if (!serviceId) {
      setLinkedClamavConfig(null);
      return;
    }

    try {
      const response = await clamavApi.getConfig(serviceId);
      if (request !== clamavLinkRequest.current) return;
      const nextConfig = response.data ?? null;
      setLinkedClamavConfig(nextConfig);
      const endpoint = nextConfig?.endpoint;
      if (endpoint) {
        setEditedConfig((current) => current ? ({
          ...current,
          host: endpoint.host,
          port: endpoint.port,
        }) : current);
        setHasChanges(true);
      }
    } catch {
      if (request === clamavLinkRequest.current) setError('Failed to load linked ClamAV service endpoint');
    }
  };

  const renderConfigForm = () => {
    if (!editedConfig) return null;

    const baseConfig = selectedServerId !== 'default' ? configData?.base.config : undefined;
    const commonProps = {
      config: editedConfig,
      onChange: handleConfigChange,
      baseConfig,
    };

    switch (selectedFile) {
      case 'server.json5':
        return <ServerConfigForm {...commonProps} />;
      case 'queue.json5':
        return <QueueConfigForm {...commonProps} />;
      case 'storage.json5':
        return <StorageConfigForm {...commonProps} />;
      case 'relay.json5':
        return <RelayConfigForm {...commonProps} />;
      case 'dovecot.json5':
        return <DovecotConfigForm {...commonProps} />;
      case 'client.json5':
        return <ClientConfigForm {...commonProps} />;
      case 'properties.json5':
        return <PropertiesConfigForm {...commonProps} />;
      case 'clamav.json5':
        return (
          <ClamavConfigForm
            {...commonProps}
            clamavServices={clamavServices}
            linkedServiceId={clamavLink}
            onLinkedServiceChange={handleClamavLinkChange}
            linkedEndpoint={linkedClamavConfig?.endpoint ?? null}
            linkInherited={clamavLinkInherited}
            linkedStreamMaxLength={linkedClamavConfig?.clamd.streamMaxLength ?? null}
            messageSizeLimit={messageSizeLimit}
          />
        );
      case 'rspamd.json5':
        return <RspamdConfigForm {...commonProps} />;
      case 'bots.json5':
        return <BotsConfigForm {...commonProps} />;
      case 'webhooks.json5':
        return <WebhooksConfigForm {...commonProps} />;
      case 'scanners.json5':
        return <ScannersConfigForm {...commonProps} />;
      case 'whitelist.json5':
        return <WhitelistConfigForm {...commonProps} />;
      case 'blocklist.json5':
        return <BlocklistConfigForm {...commonProps} />;
      case 'blackhole.json5':
        return <BlackholeConfigForm {...commonProps} />;
      case 'geoip.json5':
        return <GeoIpConfigForm {...commonProps} />;
      case 'prometheus.json5':
        return <PrometheusConfigForm {...commonProps} />;
      case 'distributed-rate.json5':
        return <DistributedRateConfigForm {...commonProps} />;
      case 'users.json5':
        return <UsersConfigForm {...commonProps} />;
      case 'proxy.json5':
        return <ProxyConfigForm {...commonProps} />;
      case 'stalwart.json5':
        return <StalwartConfigForm {...commonProps} />;
      case 's3.json5':
        return <S3ConfigForm {...commonProps} />;
      case 'vault.json5':
        return <VaultConfigForm {...commonProps} />;
      default:
        return (
          <JsonConfigForm
            config={editedConfig}
            onChange={handleConfigChange}
            onValidityChange={(valid) => { setIsTextInvalid(!valid); setHasChanges(true); }}
          />
        );
    }
  };

  const handleSync = async () => {
    setIsSyncing(true);
    setError('');
    setSuccess('');
    setRuntimeStatus(null);
    setSyncResult(undefined);
    try {
      const res = await robinConfigApi.reload(reloadServiceId);
      setSyncResult(res.data?.sync);
      if (res.data?.applied !== true) throw new Error('Robin did not confirm configuration application.');
      setApplyState(res.data.restartRequired ? 'restart-needed' : 'applied');
      setSuccess(res.data.restartRequired
        ? 'Robin confirmed the reload, but reports settings that require a restart. No restart was performed.'
        : 'Robin confirmed the reload on the selected endpoint. This does not certify every saved setting as effective.');
    } catch (err) {
      setApplyState('unknown');
      setError(err instanceof Error && err.message ? err.message : 'Failed to trigger Robin config reload');
    } finally {
      setIsSyncing(false);
    }
  };

  const checkRuntime = async () => {
    setIsCheckingRuntime(true);
    setError('');
    setRuntimeStatus(null);
    try {
      const response = await robinConfigApi.runtimeStatus(reloadServiceId);
      if (!response.data) throw new Error('Robin returned no runtime configuration status.');
      setRuntimeStatus(response.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read runtime configuration status');
    } finally { setIsCheckingRuntime(false); }
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center h-64">
        <Spinner className="text-robin-orange" />
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6">
        <PageHeader
          icon={appIcons.robinConfig}
          title="Robin config"
          description="Save database configuration separately from applying it. A fleet reload target is not a configuration server ID; each target loads its own overrides."
          actions={(
            <div className="flex items-center gap-2">
              <button onClick={fetchFiles} disabled={isSyncing} className="btn btn-secondary">
                <RefreshCw className="w-4 h-4" />
                Refresh
              </button>
              <label className="text-sm">Reload target
                <select className="input" value={reloadServiceId} disabled={isSyncing || isCheckingRuntime} onChange={e => { setReloadServiceId(e.target.value); setApplyState('unknown'); setSuccess(''); setRuntimeStatus(null); setSyncResult(undefined); }}>
                  <option value="default">Configured default endpoint</option>
                  {robinServices.map(service => <option key={service.serviceId} value={service.serviceId}>{service.name}</option>)}
                </select>
              </label>
              <button onClick={() => void checkRuntime()} disabled={isSyncing || isCheckingRuntime || isLoadingConfig || (files.length > 0 && !configData)} className="btn btn-secondary">Check runtime</button>
              <button onClick={() => void handleSync()} disabled={isSyncing || isCheckingRuntime || isLoadingConfig || (files.length > 0 && !configData) || hasChanges || isSaving} className="btn btn-primary">
                <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
                {isSyncing ? 'Syncing…' : 'Sync now'}
              </button>
            </div>
          )}
        />
      </div>

      <p className="mb-4 text-sm text-gray-500" role="status">
        {applyState === 'unknown' && 'Runtime apply state: unknown. Database content is not proof of effective configuration.'}
        {applyState === 'saved' && 'Runtime apply state: saved; application not confirmed. Restart-only settings still require a planned restart.'}
        {applyState === 'applied' && 'Runtime apply state: reload confirmed for the selected endpoint. Check effective settings and restart-only changes separately.'}
        {applyState === 'restart-needed' && 'Runtime apply state: restart needed for settings reported by Robin.'}
      </p>

      <SyncProblems sync={runtimeStatus ? runtimeStatus.sync as RobinConfigSync | undefined : syncResult} />

      {runtimeStatus && <details className="card mb-4 p-4" open>
        <summary>Loaded source fingerprints and reload capability</summary>
        <p className="my-2 text-sm text-gray-500">Reported by the selected Robin process, not inferred from database saves. Hashes cover normalized parsed source before secret expansion, not live listener or pool settings.</p>
        <pre className="overflow-auto text-xs">{JSON.stringify(runtimeStatus, null, 2)}</pre>
      </details>}

      {error && (
        <div className="bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-400 p-4 rounded-lg mb-6 flex items-center gap-2">
          <AlertTriangle className="w-5 h-5" />
          <span className="flex-1">{error}{hasConflict && ' Your edits are still in the form below.'}</span>
          {hasConflict && (
            <>
              <button type="button" className="btn btn-secondary" onClick={async () => { if (await mayDiscardChanges()) await fetchConfig(); }}>Load the newer version</button>
              <button type="button" className="btn btn-secondary" onClick={async () => { if (await confirm('Replace the newer version with the one in this form?')) await handleSave(true); }}>Save mine over it</button>
            </>
          )}
        </div>
      )}

      {success && (
        <div className={`${applyState === 'restart-needed' ? 'bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-300' : 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400'} p-4 rounded-lg mb-6 flex items-center gap-2`}>
          <CheckCircle className="w-5 h-5" />
          {success}
        </div>
      )}

      {files.length === 0 ? (
        <div className="card p-8 text-center">
          <p className="text-gray-500 dark:text-gray-400 mb-4">
            No configuration files found in the database.
          </p>
          <p className="text-sm text-gray-400">
            Configuration files are synced from Robin's config directory when the server starts.
          </p>
        </div>
      ) : (
        <div className="flex flex-col lg:flex-row gap-6">
          {/* File tabs sidebar */}
          <div className="lg:w-64 shrink-0">
            <div className="card p-2 sticky top-4">
              <div className="text-xs font-medium text-gray-500 dark:text-gray-400 px-3 py-2">
                Config files
              </div>
              <nav className="space-y-1">
                {files.map((file) => {
                  const Icon = ICONS[file.fileName] || Layers;
                  const isActive = selectedFile === file.fileName;
                  const hasOverride = file.serverIds.length > 1;
                  return (
                    <button
                      key={file.fileName}
                      onClick={() => void selectFile(file.fileName)}
                      disabled={isSaving}
                      className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left text-sm transition-colors ${
                        isActive
                          ? 'bg-robin-orange/10 text-robin-orange'
                          : 'hover:bg-gray-100 dark:hover:bg-robin-gray-700'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="flex-1 truncate">{LABELS[file.fileName] || file.fileName.replace('.json5', '')}</span>
                      {hasOverride && (
                        <span className="text-xs bg-robin-orange/20 text-robin-orange px-1.5 py-0.5 rounded-sm">
                          {file.serverIds.length}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          </div>

          {/* Config editor */}
          <div className="flex-1 min-w-0">
            <div className="card">
              {/* Header */}
              <div className="p-4 border-b border-gray-200 dark:border-robin-gray-700">
                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex-1 min-w-36">
                    <h2 className="text-lg font-semibold">
                      {LABELS[selectedFile || ''] || selectedFile}
                    </h2>
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {configData?.base.updatedAt && (
                        <>Last updated: {new Date(configData.base.updatedAt).toLocaleString()}</>
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {/* Server ID selector */}
                    <div className="flex items-center gap-2">
                      <label className="text-sm text-gray-600 dark:text-gray-400">Server:</label>
                      <select
                        value={selectedServerId}
                        onChange={(e) => void selectServer(e.target.value)}
                        disabled={isSaving}
                        className="input py-1.5 text-sm"
                      >
                        {serverIds.map((id) => (
                          <option key={id} value={id}>
                            {id === 'default' ? 'Default (base)' : id}
                          </option>
                        ))}
                      </select>
                    </div>
                    {/* View Diff link */}
                    <Link
                      to="/robin/config/diff"
                      className="btn btn-secondary"
                    >
                      <GitCompare className="w-4 h-4" />
                      Diff
                    </Link>
                    {/* Save As button */}
                    <button
                      onClick={() => setShowSaveAsModal(true)}
                      disabled={isSaving || !configData || isTextInvalid}
                      className="btn btn-secondary"
                    >
                      <Copy className="w-4 h-4" />
                      Save as
                    </button>
                    {/* Save button */}
                    <button
                      onClick={() => void handleSave()}
                      disabled={isSaving || !hasChanges || isTextInvalid}
                      className="btn btn-primary"
                    >
                      {isSaving ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <Save className="w-4 h-4" />
                      )}
                      Save
                    </button>
                  </div>
                </div>

                {/* Override indicator */}
                {selectedServerId !== 'default' && (
                  <div className="mt-3 p-3 bg-robin-orange/10 rounded-lg">
                    <p className="text-sm text-robin-orange">
                      Editing override for <strong>{selectedServerId}</strong>. 
                      {configData?.override ? (
                        <> This server has {Object.keys(configData.override.config).length} overridden fields.</>
                      ) : (
                        <> No overrides exist yet. Changes will create a new override.</>
                      )}
                    </p>
                  </div>
                )}
              </div>

              {/* Form */}
              <div className="p-4">
                {isLoadingConfig ? (
                  <div className="flex justify-center py-8">
                    <Spinner className="text-robin-orange" />
                  </div>
                ) : (
                  <fieldset disabled={isSaving} className="min-w-0">{renderConfigForm()}</fieldset>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Save As Modal */}
      {showSaveAsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="bg-white dark:bg-robin-gray-800 rounded-lg shadow-xl max-w-md w-full mx-4">
            <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-robin-gray-700">
              <h3 className="text-lg font-semibold">Save as server override</h3>
              <button
                onClick={() => setShowSaveAsModal(false)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 space-y-4">
              <p className="text-sm text-gray-600 dark:text-gray-400">
                Create a server-specific override that will be merged with the default configuration.
                Only fields that differ from the default will be saved.
              </p>
              <div>
                <label className="form-label">Server ID</label>
                <input
                  type="text"
                  value={newServerId}
                  onChange={(e) => setNewServerId(e.target.value)}
                  placeholder="e.g., robin1, production, staging"
                  className="form-input"
                  autoFocus
                />
                <p className="form-hint">
                  Unique identifier for this server configuration
                </p>
              </div>
              {serverIds.filter(id => id !== 'default').length > 0 && (
                <div className="text-sm">
                  <span className="text-gray-500 dark:text-gray-400">Existing servers: </span>
                  {serverIds.filter(id => id !== 'default').map((id, i) => (
                    <span key={id}>
                      {i > 0 && ', '}
                      <button
                        type="button"
                        className="text-robin-orange hover:underline"
                        onClick={() => setNewServerId(id)}
                      >
                        {id}
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 p-4 border-t border-gray-200 dark:border-robin-gray-700">
              <button
                onClick={() => setShowSaveAsModal(false)}
                className="btn btn-secondary"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveAs}
                disabled={isSaving || !newServerId.trim()}
                className="btn btn-primary"
              >
                {isSaving ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
                Save Override
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
