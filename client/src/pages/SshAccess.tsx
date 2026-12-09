import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { adminsApi, agentsApi, sshAccessApi } from '../api/client';
import { SecurityBadge, SecurityError, SecurityTime } from '../components/fleet/hostSecurityUi';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Modal } from '../components/ui/Modal';
import { SegmentedFilter } from '../components/ui/SegmentedFilter';
import { PageHeader } from '../components/ui/PageHeader';
import { Table, type Column } from '../components/ui/Table';
import { appIcons } from '../constants/appIcons';
import { useConfirm } from '../context/ConfirmContext';
import type { SshAccessGrant, SshAccessGrantInput } from '../types/ssh-access';
import { labelList, textToLabels } from '../utils/labels';

type Draft = {
  subject: 'user' | 'networks';
  adminId: string;
  networks: string;
  scope: 'all' | 'labels' | 'host';
  labels: string;
  agentId: string;
  expiresAt: string;
  reason: string;
};

const subjectOptions = [{ value: 'user', label: 'User' }, { value: 'networks', label: 'Networks' }] as const;
const scopeOptions = [{ value: 'labels', label: 'By label' }, { value: 'host', label: 'One host' }, { value: 'all', label: 'All hosts' }] as const;

const emptyDraft: Draft = { subject: 'user', adminId: '', networks: '', scope: 'labels', labels: '', agentId: '', expiresAt: '', reason: '' };

function grantSubject(grant: SshAccessGrant) {
  if (grant.adminId !== null) return <span><span className="font-medium">{grant.adminName}</span></span>;
  return <span className="font-mono text-sm">{grant.network}</span>;
}

function grantScope(grant: SshAccessGrant) {
  if (grant.ownerAdminId !== null) return <span>Hosts {grant.ownerName} may reach</span>;
  if (grant.agentId) return <span>{grant.agentName ?? grant.agentId}</span>;
  const labels = labelList(grant.hostLabels);
  if (!labels.length) return <span>All gated hosts</span>;
  return <div className="flex flex-wrap gap-1">{labels.map(label => <SecurityBadge key={label}>{label}</SecurityBadge>)}</div>;
}

function toInput(draft: Draft): SshAccessGrantInput | string {
  const input: SshAccessGrantInput = { reason: draft.reason.trim() };
  if (draft.subject === 'user') {
    if (!draft.adminId) return 'Choose a user';
    input.adminId = Number(draft.adminId);
  } else {
    input.networks = draft.networks.split(/[\s,]+/).map(item => item.trim()).filter(Boolean);
    if (!input.networks.length) return 'Enter at least one network';
    if (!draft.expiresAt) return 'Network grants need an expiry';
  }
  if (draft.scope === 'labels') {
    const parsed = textToLabels(draft.labels);
    if (parsed.error) return parsed.error;
    if (!Object.keys(parsed.labels).length) return 'Enter at least one label, or choose all gated hosts';
    input.hostLabels = parsed.labels;
  } else if (draft.scope === 'host') {
    if (!draft.agentId) return 'Choose a host';
    input.agentId = draft.agentId;
  }
  input.expiresAt = draft.expiresAt ? new Date(draft.expiresAt).toISOString() : null;
  return input;
}

export function SshAccessPage() {
  const confirm = useConfirm();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  const grants = useQuery({ queryKey: ['ssh-access', 'grants'], queryFn: async () => (await sshAccessApi.grants()).data ?? [] });
  const users = useQuery({
    queryKey: ['ssh-access', 'users'], enabled: draft !== null,
    queryFn: async () => ((await adminsApi.list(1, 200)).data ?? []).filter(user => !user.disabled),
  });
  const hosts = useQuery({ queryKey: ['ssh-access', 'hosts'], enabled: draft !== null, queryFn: async () => (await agentsApi.list()).data ?? [] });
  const mutation = useMutation({
    mutationFn: async (change: { create: SshAccessGrantInput } | { remove: string }) => {
      if ('remove' in change) await sshAccessApi.deleteGrant(change.remove);
      else await sshAccessApi.createGrant(change.create);
    },
    onSuccess: async (_data, change) => {
      await client.invalidateQueries({ queryKey: ['ssh-access'] });
      setDraft(null);
      setNotice('remove' in change ? 'Grant removed.' : 'Grant added.');
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const input = toInput(draft);
    if (typeof input === 'string') {
      setFormError(input);
      return;
    }
    setFormError('');
    mutation.mutate({ create: input });
  }

  async function remove(grant: SshAccessGrant) {
    const subject = grant.adminId !== null ? grant.adminName : grant.network;
    if (!(await confirm(`Remove SSH access for ${subject}? Open sessions stay connected.`))) return;
    setNotice('');
    mutation.mutate({ remove: grant.id });
  }

  const columns: Column<SshAccessGrant>[] = [
    { key: 'subject', header: 'Who', render: grantSubject },
    { key: 'scope', header: 'Hosts', render: grantScope },
    {
      key: 'expiresAt', header: 'Expires',
      render: grant => grant.expiresAt ? <SecurityTime value={grant.expiresAt} /> : <span className="text-gray-500 dark:text-gray-400">Never</span>,
    },
    { key: 'reason', header: 'Reason', render: grant => grant.reason || <span className="text-gray-500">—</span> },
    { key: 'createdBy', header: 'Added by', render: grant => grant.createdBy ?? <span className="text-gray-500">—</span> },
    {
      key: 'actions', header: <span className="block text-right">Actions</span>,
      render: grant => (
        <div className="flex justify-end">
          <Button size="sm" variant="danger" aria-label={`Remove grant ${grant.id}`} disabled={mutation.isPending} onClick={() => void remove(grant)}>Remove</Button>
        </div>
      ),
    },
  ];

  const set = (patch: Partial<Draft>) => setDraft(current => current ? { ...current, ...patch } : current);

  return (
    <div className="space-y-5">
      <Link className="inline-flex items-center gap-2 text-sm font-medium text-robin-orange hover:underline" to="/fleet/security">
        <ArrowLeft aria-hidden="true" className="h-4 w-4" /> All security hosts
      </Link>
      <PageHeader icon={appIcons.hostSecurity} title="SSH access"
        description="Who may connect over SSH to hosts where Robin Agent's SSH gate is on."
        actions={<Button onClick={() => { mutation.reset(); setFormError(''); setNotice(''); setDraft(emptyDraft); }}>
          <Plus aria-hidden="true" className="h-4 w-4" /> Add grant
        </Button>} />
      {notice && <p role="status" className="text-sm text-green-700 dark:text-green-300">{notice}</p>}
      {!draft && <SecurityError error={mutation.error} label="Could not remove the grant" />}
      <section aria-label="SSH access grants" className="card overflow-hidden">
        {grants.error && <div className="p-4"><SecurityError error={grants.error} label="Could not load SSH access grants" retry={() => void grants.refetch()} isRetrying={grants.isFetching} /></div>}
        <Table columns={columns} data={grants.data ?? []} keyField="id" scrollLabel="SSH access grants"
          isLoading={grants.isPending} emptyMessage="No grants yet." />
      </section>
      {draft && (
        <Modal isOpen size="lg" title="Add SSH access grant" onClose={() => { if (!mutation.isPending) setDraft(null); }}>
          <form className="space-y-4" onSubmit={submit}>
            <SegmentedFilter ariaLabel="Who" options={subjectOptions} value={draft.subject} onChange={subject => set({ subject })} />
            {draft.subject === 'user' ? (
              <label className="block space-y-1 text-sm font-medium">
                <span>User</span>
                <select className="input" value={draft.adminId} onChange={event => set({ adminId: event.target.value })}>
                  <option value="">Choose a user</option>
                  {(users.data ?? []).map(user => <option key={user.id} value={user.id}>{user.name} ({user.email})</option>)}
                </select>
              </label>
            ) : (
              <label className="block space-y-1 text-sm font-medium">
                <span>IP addresses or CIDRs</span>
                <textarea className="input min-h-20 font-mono text-sm" value={draft.networks}
                  placeholder="203.0.113.7 2001:db8::/48" onChange={event => set({ networks: event.target.value })} />
              </label>
            )}
            <SegmentedFilter ariaLabel="Hosts" options={scopeOptions} value={draft.scope} onChange={scope => set({ scope })} />
            {draft.scope === 'labels' && (
              <Input aria-label="Host labels" placeholder="env=staging, role=mail" value={draft.labels}
                onChange={event => set({ labels: event.target.value })} />
            )}
            {draft.scope === 'host' && (
              <select aria-label="Host" className="input" value={draft.agentId} onChange={event => set({ agentId: event.target.value })}>
                <option value="">Choose a host</option>
                {(hosts.data ?? []).map(host => <option key={host.agentId} value={host.agentId}>{host.name}</option>)}
              </select>
            )}
            <Input label={draft.subject === 'networks' ? 'Expires (at most seven days)' : 'Expires (optional)'} type="datetime-local"
              required={draft.subject === 'networks'} value={draft.expiresAt} onChange={event => set({ expiresAt: event.target.value })} />
            <Input label="Reason (optional)" maxLength={256} value={draft.reason} onChange={event => set({ reason: event.target.value })} />
            {formError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{formError}</p>}
            <SecurityError error={mutation.error} label="Could not add the grant" />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setDraft(null)} disabled={mutation.isPending}>Cancel</Button>
              <Button type="submit" isLoading={mutation.isPending}>Add grant</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
