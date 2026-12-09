import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sshAccessApi } from '../../api/client';
import { labelList } from '../../utils/labels';
import type { SshAccessGrant } from '../../types/ssh-access';
import { SecurityBadge, SecurityError, SecurityTime } from '../fleet/hostSecurityUi';
import { Button } from '../ui/Button';

function hosts(grant: SshAccessGrant): string {
  if (grant.agentId) return grant.agentName ?? grant.agentId;
  const labels = labelList(grant.hostLabels);
  return labels.length ? `Hosts labelled ${labels.join(', ')}` : 'All gated hosts';
}

/** The signed-in user's SSH access, and admitting their current address without Beacon. */
export function MySshAccess() {
  const client = useQueryClient();
  const [minutes, setMinutes] = useState(60);
  const access = useQuery({ queryKey: ['ssh-access', 'mine'], queryFn: async () => (await sshAccessApi.mine()).data });
  const mutation = useMutation({
    mutationFn: async (change: { admit: number } | { remove: string }) => {
      if ('remove' in change) await sshAccessApi.removeOwnAddress(change.remove);
      else await sshAccessApi.admitOwnAddress(change.admit);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['ssh-access', 'mine'] }),
  });

  if (access.isPending) return null;
  if (access.error || !access.data) return <SecurityError error={access.error} label="Could not load your SSH access" />;
  const { grants, ownAddresses, currentAddress } = access.data;

  return (
    <section className="card space-y-3 p-6" aria-labelledby="my-ssh-access-heading">
      <h2 id="my-ssh-access-heading" className="text-lg font-semibold">SSH access</h2>
      {grants.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          You have no SSH access grants.
        </p>
      ) : (
        <>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            These hosts admit your Robin Beacon devices' current addresses:
          </p>
          <ul className="space-y-1 text-sm">
            {grants.map(grant => (
              <li key={grant.id}>
                {hosts(grant)}{grant.expiresAt && <> · until <SecurityTime value={grant.expiresAt} /></>}
              </li>
            ))}
          </ul>
          <div className="space-y-2 border-t border-gray-200 pt-3 dark:border-robin-gray-700">
            <h3 className="font-medium">Without Robin Beacon</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Admit this browser's address{currentAddress && <> (<code>{currentAddress}</code>)</>} on the same hosts.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label="How long" className="input w-auto" value={minutes} onChange={event => setMinutes(Number(event.target.value))}>
                <option value={30}>30 minutes</option>
                <option value={60}>1 hour</option>
                <option value={240}>4 hours</option>
                <option value={480}>8 hours</option>
              </select>
              <Button size="sm" onClick={() => mutation.mutate({ admit: minutes })} isLoading={mutation.isPending}>Admit my current address</Button>
            </div>
            {ownAddresses.length > 0 && (
              <ul className="space-y-1 text-sm">
                {ownAddresses.map(grant => (
                  <li key={grant.id} className="flex flex-wrap items-center gap-2">
                    <SecurityBadge>{grant.network}</SecurityBadge>
                    until <SecurityTime value={grant.expiresAt!} />
                    <Button size="sm" variant="secondary" disabled={mutation.isPending} onClick={() => mutation.mutate({ remove: grant.id })}>Remove</Button>
                  </li>
                ))}
              </ul>
            )}
            <SecurityError error={mutation.error} label="Could not update your addresses" />
          </div>
        </>
      )}
    </section>
  );
}
