import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { beaconApi } from '../../api/client';
import { Button } from '../ui/Button';
import type { BeaconDownloadInfo } from '../../types/beacon';
import { appUrl } from '../../utils/basePath';

type DownloadTarget = {
  platform: 'windows' | 'darwin' | 'linux';
  arch: 'amd64' | 'arm64' | 'universal';
  label: string;
  asset: string;
};

const targets: DownloadTarget[] = [
  { platform: 'windows', arch: 'amd64', label: 'Windows (x64)', asset: 'robin-beacon-windows-amd64.zip' },
  { platform: 'windows', arch: 'arm64', label: 'Windows (ARM64)', asset: 'robin-beacon-windows-arm64.zip' },
  { platform: 'darwin', arch: 'universal', label: 'macOS (Universal)', asset: 'robin-beacon-darwin-universal.zip' },
  { platform: 'linux', arch: 'amd64', label: 'Linux (x64)', asset: 'robin-beacon-linux-amd64.tar.gz' },
  { platform: 'linux', arch: 'arm64', label: 'Linux (ARM64)', asset: 'robin-beacon-linux-arm64.tar.gz' },
];

function detectedTarget(): DownloadTarget {
  const agent = `${navigator.userAgent} ${navigator.platform}`.toLowerCase();
  if (agent.includes('mac') || agent.includes('darwin')) return targets[2];
  if (agent.includes('win')) return agent.includes('arm64') || agent.includes('aarch64') ? targets[1] : targets[0];
  if (agent.includes('linux')) return agent.includes('arm64') || agent.includes('aarch64') ? targets[4] : targets[3];
  return targets[0];
}

function releaseAssetUrl(info: BeaconDownloadInfo, asset: string): string | null {
  if (!info.serverVersion) return null;
  return `${info.releaseBaseUrl.replace(/\/+$/, '')}/download/${encodeURIComponent(info.serverVersion)}/${asset}`;
}

export function BeaconDownloads() {
  const [target, setTarget] = useState<DownloadTarget>(detectedTarget);
  const [copyState, setCopyState] = useState('');
  const downloadInfo = useQuery({
    queryKey: ['beacon-download-info'],
    queryFn: async () => {
      const { data } = await beaconApi.downloadInfo();
      if (!data) throw new Error('The server did not return Beacon download information.');
      return data;
    },
  });
  const info = downloadInfo.data;
  const downloadUrl = info ? releaseAssetUrl(info, target.asset) : null;
  const checksumUrl = info ? releaseAssetUrl(info, 'SHA256SUMS.beacon') : null;
  // Beacon appends its paths to this URL, so it must include the base path.
  const serverUrl = appUrl(window.location.origin, import.meta.env.BASE_URL);

  async function copyServerUrl() {
    try {
      await navigator.clipboard.writeText(serverUrl);
      setCopyState('Copied');
    } catch {
      setCopyState('Copy failed; select the URL to copy it.');
    }
  }

  return (
    <section className="card space-y-4 p-6" aria-labelledby="beacon-download-heading">
      <div>
        <h2 id="beacon-download-heading" className="text-lg font-semibold">Get Robin Beacon</h2>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Download the client for this Robin Admin server, then sign in with your account.
        </p>
      </div>
      {downloadInfo.isPending ? (
        <p className="text-sm text-gray-500">Loading download information...</p>
      ) : downloadInfo.error ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          Could not load Beacon download information: {downloadInfo.error.message}
        </p>
      ) : info ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-52 space-y-1 text-sm font-medium">
              <span>Platform</span>
              <select
                className="block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 dark:border-robin-gray-700 dark:bg-robin-gray-900 dark:text-white"
                value={target.asset}
                onChange={event => {
                  const selected = targets.find(item => item.asset === event.target.value);
                  if (selected) setTarget(selected);
                }}
              >
                {targets.map(item => <option key={item.asset} value={item.asset}>{item.label}</option>)}
              </select>
            </label>
            {downloadUrl ? (
              <a className="btn btn-primary px-4 py-2" href={downloadUrl} target="_blank" rel="noopener noreferrer">
                Download {target.label}
              </a>
            ) : (
              <span className="text-sm text-amber-700 dark:text-amber-400">
                This server has not advertised a Beacon release version.
              </span>
            )}
          </div>
          {checksumUrl && (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Version {info.serverVersion} · <a className="underline" href={checksumUrl} target="_blank" rel="noopener noreferrer">
                SHA-256 checksums
              </a>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="font-medium">Robin Admin server:</span>
            <code className="break-all rounded bg-gray-100 px-2 py-1 dark:bg-robin-gray-800">{serverUrl}</code>
            <Button size="sm" variant="secondary" onClick={() => void copyServerUrl()}>Copy server URL</Button>
            {copyState && <span role="status">{copyState}</span>}
          </div>
        </div>
      ) : null}
    </section>
  );
}
