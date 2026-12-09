import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { sshAccessApi } from '../../api/client';
import { useConfirm } from '../../context/ConfirmContext';
import type { SshAccessEntry, SshGateState, SshRefusedLogin } from '../../types/ssh-access';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { Table, type Column } from '../ui/Table';
import { SecurityBadge, SecurityError, SecurityTime } from './hostSecurityUi';

const OPEN_MINUTES = 30;

const modeLabels: Record<SshGateState['mode'], { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  enforcing: { label: 'Enforcing', tone: 'success' },
  open_outage: { label: 'Open: Robin Admin unreachable', tone: 'warning' },
  open_error: { label: 'Open: error', tone: 'warning' },
  disabled: { label: 'Disabled on the host', tone: 'neutral' },
  unavailable: { label: 'Unavailable on this host', tone: 'neutral' },
};

const entryKinds: Record<SshAccessEntry['kind'], string> = {
  beacon: 'Robin Beacon', self: 'Own address', grant: 'Network grant',
};

type EntryRow = SshAccessEntry & { rowKey: string };

const entryColumns: Column<EntryRow>[] = [
  { key: 'network', header: 'Network', render: entry => <span className="font-mono text-sm">{entry.network}</span> },
  { key: 'kind', header: 'Why', render: entry => <SecurityBadge tone={entry.kind === 'grant' ? 'neutral' : 'info'}>{entryKinds[entry.kind]}</SecurityBadge> },
  {
    key: 'who', header: 'Who',
    render: entry => entry.adminName
      ? <span>{entry.adminName}{entry.deviceName && <span className="text-gray-500"> · {entry.deviceName}</span>}</span>
      : entry.reason || <span className="text-gray-500">—</span>,
  },
  { key: 'expiresAt', header: 'Until', render: entry => <SecurityTime value={entry.expiresAt} /> },
];

const refusedColumns: Column<SshRefusedLogin>[] = [
  { key: 'sourceIp', header: 'Source', render: login => <span className="font-mono text-sm">{login.sourceIp}</span> },
  { key: 'users', header: 'Accounts', render: login => login.users.join(', ') || '—' },
  { key: 'logins', header: 'Logins (30 days)', render: login => <span className="tabular-nums">{login.logins}</span> },
  { key: 'lastSeenAt', header: 'Last', render: login => <SecurityTime value={login.lastSeenAt} /> },
];

export function HostSshAccess({ hostId, hostName }: { hostId: string; hostName: string }) {
  const confirm = useConfirm();
  const client = useQueryClient();
  const host = useQuery({ queryKey: ['ssh-access', 'host', hostId], queryFn: async () => (await sshAccessApi.host(hostId)).data });
  const open = useMutation({
    mutationFn: () => sshAccessApi.createGrant({
      networks: ['0.0.0.0/0', '::/0'], agentId: hostId, reason: `Opened from the ${hostName} security page`,
      expiresAt: new Date(Date.now() + OPEN_MINUTES * 60_000).toISOString(),
    }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['ssh-access'] }),
  });

  async function openGate() {
    if (!(await confirm(`Let any address connect to SSH on ${hostName} for ${OPEN_MINUTES} minutes? SSH keys are still required.`))) return;
    open.mutate();
  }

  if (host.isPending) return <div className="card flex justify-center p-8"><Spinner label="Loading SSH access" /></div>;
  if (host.error || !host.data) return <SecurityError error={host.error} label="Could not load SSH access" retry={() => void host.refetch()} isRetrying={host.isFetching} />;
  const { gate, entries, refusedLogins } = host.data;
  const mode = gate ? modeLabels[gate.mode] : null;

  return (
    <div className="space-y-4">
      <section aria-labelledby="ssh-gate-heading" className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="ssh-gate-heading" className="font-semibold">SSH gate</h2>
          <div className="flex flex-wrap gap-2">
            <Link className="btn btn-secondary" to="/fleet/security/ssh-access">Manage grants</Link>
            <Button variant="secondary" onClick={() => void openGate()} isLoading={open.isPending}>Open for {OPEN_MINUTES} minutes</Button>
          </div>
        </div>
        {gate && mode ? (
          <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div><dt className="text-gray-500">State</dt><dd><SecurityBadge tone={mode.tone}>{mode.label}</SecurityBadge></dd></div>
            <div><dt className="text-gray-500">Ports</dt><dd>{gate.ports.join(', ') || '—'}</dd></div>
            <div><dt className="text-gray-500">Break-glass networks (set on the host)</dt><dd className="font-mono">{gate.breakGlass.join(', ') || '—'}</dd></div>
            <div><dt className="text-gray-500">Reported</dt><dd><SecurityTime value={gate.reportedAt} /></dd></div>
            {gate.error && <div className="sm:col-span-2 lg:col-span-4"><dt className="text-gray-500">Last error</dt><dd>{gate.error}</dd></div>}
          </dl>
        ) : (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            This host's agent hasn't reported an SSH gate yet.
          </p>
        )}
        <SecurityError error={open.error} label="Could not open SSH" />
      </section>
      <section aria-label="Admitted networks" className="card overflow-hidden">
        <h2 className="border-b border-gray-200 px-4 py-3 font-semibold dark:border-robin-gray-700">Admitted now</h2>
        <Table columns={entryColumns} keyField="rowKey"
          data={entries.map((entry, index) => ({ ...entry, rowKey: `${entry.kind}:${entry.grantId ?? index}:${entry.network}` }))}
          scrollLabel="Admitted networks" emptyMessage="Only break-glass networks." />
      </section>
      <section aria-label="Logins the gate would refuse" className="card overflow-hidden">
        <div className="border-b border-gray-200 px-4 py-3 dark:border-robin-gray-700">
          <h2 className="font-semibold">Recent logins the gate would refuse</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Logins from the last 30 days that current grants wouldn't admit.
          </p>
        </div>
        <Table columns={refusedColumns} data={refusedLogins} keyField="sourceIp" scrollLabel="Refused logins"
          emptyMessage="None." />
      </section>
    </div>
  );
}
