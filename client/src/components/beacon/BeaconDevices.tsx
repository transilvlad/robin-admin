import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { beaconApi } from '../../api/client';
import { SecurityBadge, SecurityError, SecurityTime } from '../fleet/hostSecurityUi';
import { Button } from '../ui/Button';
import { Table, type Column } from '../ui/Table';
import { useConfirm } from '../../context/ConfirmContext';
import type { BeaconDevice } from '../../types/beacon';

export function BeaconDevices({ admin = false }: { admin?: boolean }) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const key = ['beacon-devices', admin ? 'all' : 'mine'];
  const devices = useQuery({
    queryKey: key,
    queryFn: async () => {
      const { data } = await beaconApi.devices(admin);
      if (!data) throw new Error('The server did not return the device list.');
      return data;
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => beaconApi.revoke(id, admin),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['beacon-devices'] });
      await queryClient.invalidateQueries({ queryKey: ['host-security', 'addresses'] });
    },
  });
  const columns: Column<BeaconDevice>[] = [
    {
      key: 'name', header: 'Device',
      render: device => (
        <div>
          <div className="font-medium">{device.name}</div>
          <div className="text-xs text-gray-500">{device.platform} / {device.arch} · {device.appVersion}</div>
          {admin && <div className="text-xs text-gray-500">{device.adminName} ({device.adminEmail})</div>}
        </div>
      ),
    },
    {
      key: 'addresses', header: 'Known networks / expiry',
      render: device => device.addresses.length ? (
        <div className="space-y-1">
          {device.addresses.map(address => (
            <div key={address.family}>
              <span className="font-mono text-xs">{address.network}</span>{' '}
              <span className="text-xs">until <SecurityTime value={address.expiresAt} /></span>
            </div>
          ))}
        </div>
      ) : <span className="text-gray-500">None</span>,
    },
    {
      key: 'lastSeenAt', header: 'Last seen',
      render: device => device.lastSeenAt ? <SecurityTime value={device.lastSeenAt} /> : 'Never',
    },
    {
      key: 'revokedAt', header: 'Status',
      render: device => device.revokedAt
        ? <SecurityBadge>Revoked</SecurityBadge>
        : <SecurityBadge tone="success">Authorized</SecurityBadge>,
    },
    {
      key: 'actions', header: 'Actions',
      render: device => !device.revokedAt && (
        <Button size="sm" variant="danger" disabled={revoke.isPending}
          aria-label={`Revoke ${device.name}`}
          onClick={() => {
            void (async () => {
              if (await confirm(`Revoke ${device.name}? Its known addresses will expire immediately.`)) {
                revoke.mutate(device.id);
              }
            })();
          }}>Revoke</Button>
      ),
    },
  ];

  return (
    <div className="space-y-3">
      {!admin && (
        <p className="text-sm text-gray-500">
          <a href="https://github.com/transilvlad/robin-admin/releases" target="_blank" rel="noopener noreferrer"
            className="underline">Download Robin Beacon</a> for Windows, macOS, or Linux.
        </p>
      )}
      <SecurityError error={devices.error} label="Could not load Beacon devices"
        retry={() => void devices.refetch()} isRetrying={devices.isFetching} />
      <SecurityError error={revoke.error} label="Could not revoke the device" />
      {(devices.isPending || devices.data) && (
        <Table columns={columns} data={devices.data ?? []} keyField="id" scrollLabel="Robin Beacon devices"
          isLoading={devices.isPending} emptyMessage="No Robin Beacon devices are registered." />
      )}
    </div>
  );
}
