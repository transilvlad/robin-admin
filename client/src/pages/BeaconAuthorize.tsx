import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { beaconApi, type PendingApproval } from '../api/client';
import { Button } from '../components/ui/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { appIcons } from '../constants/appIcons';
import { useAuth } from '../context/AuthContext';
import type { BeaconAuthorization } from '../types/beacon';
import { formatApprovalNumber } from '../utils/format';

const callbackPattern = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/callback$/;

export function parseBeaconAuthorization(params: URLSearchParams): BeaconAuthorization | null {
  const single = (key: string) => {
    const values = params.getAll(key);
    return values.length === 1 ? values[0] : '';
  };
  const name = single('name').trim();
  const platform = single('platform');
  const arch = single('arch');
  const appVersion = single('app_version');
  const redirectUri = single('redirect_uri');
  const state = single('state');
  const codeChallenge = single('code_challenge');
  const callback = callbackPattern.exec(redirectUri);
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name)
    || !['windows', 'darwin', 'linux'].includes(platform) || !['amd64', 'arm64'].includes(arch)
    || !/^[A-Za-z0-9.+_-]{1,40}$/.test(appVersion) || !callback || Number(callback[1]) > 65535
    || !/^[A-Za-z0-9_-]{32,256}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return null;
  return {
    name,
    platform: platform as BeaconAuthorization['platform'],
    arch: arch as BeaconAuthorization['arch'],
    appVersion,
    redirectUri,
    state,
    codeChallenge,
  };
}

export function validBeaconCallback(value: string, authorization: BeaconAuthorization): boolean {
  try {
    const callback = new URL(value);
    const expected = new URL(authorization.redirectUri);
    const keys = [...callback.searchParams.keys()];
    return callback.origin === expected.origin && callback.pathname === expected.pathname && !callback.hash
      && !callback.username && !callback.password && keys.length === 2
      && callback.searchParams.getAll('state').length === 1
      && callback.searchParams.get('state') === authorization.state
      && callback.searchParams.getAll('code').length === 1
      && /^[A-Za-z0-9_-]{43}$/.test(callback.searchParams.get('code') ?? '');
  } catch {
    return false;
  }
}

export function BeaconAuthorizePage() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const authorization = parseBeaconAuthorization(params);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const unmounted = useRef(false);

  useEffect(() => () => { unmounted.current = true; }, []);

  async function approve() {
    if (!authorization || busy) return;
    setBusy(true);
    setError('');
    try {
      let response = await beaconApi.authorize(authorization);
      if (response.data && 'approval' in response.data) {
        // While sign-in approval is on, an existing Beacon device approves the new one.
        const pending = response.data.approval;
        setApproval(pending);
        let status = 'pending';
        while (status === 'pending' && !unmounted.current) {
          status = (await beaconApi.authorizeApproval(pending.id)).data?.status ?? 'expired';
        }
        if (unmounted.current) return;
        setApproval(null);
        if (status !== 'approved') throw new Error('The new device was not approved on your existing Robin Beacon.');
        response = await beaconApi.authorize(authorization, pending.id);
      }
      const callback = response.data && 'redirectTo' in response.data ? response.data.redirectTo : undefined;
      if (!callback || !validBeaconCallback(callback, authorization)) {
        throw new Error('The server returned an invalid device callback.');
      }
      window.location.assign(callback);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not authorize the device.');
      setBusy(false);
    }
  }

  function deny() {
    if (!authorization) return;
    const callback = new URL(authorization.redirectUri);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set('state', authorization.state);
    window.location.assign(callback.toString());
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader icon={appIcons.security} title="Authorize Robin Beacon"
        description="Review the device before allowing it to keep its network address known." />
      {!authorization ? (
        <p role="alert" className="rounded-lg bg-red-50 p-4 text-red-700 dark:bg-red-900/20 dark:text-red-300">
          This authorization request is invalid. Start sign-in again from Robin Beacon.
        </p>
      ) : (
        <section className="card space-y-5 p-6">
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div><dt className="text-gray-500">Account</dt><dd>{user?.name} ({user?.email})</dd></div>
            <div><dt className="text-gray-500">Device</dt><dd>{authorization.name}</dd></div>
            <div><dt className="text-gray-500">Platform</dt><dd>{authorization.platform} / {authorization.arch}</dd></div>
            <div><dt className="text-gray-500">Beacon version</dt><dd>{authorization.appVersion}</dd></div>
          </dl>
          <p className="text-sm text-gray-600 dark:text-gray-300">
            This device can update its own known network addresses until you revoke it. Known addresses classify sign-ins;
            they do not grant SSH access or change firewalls.
          </p>
          {approval && (
            <p className="rounded-lg bg-orange-50 p-4 text-sm dark:bg-orange-900/20">
              Approve this device in Robin Beacon on a device you already use. Type
              <span className="mx-1 whitespace-nowrap font-mono text-xl font-bold text-robin-orange" aria-label="Approval number">
                {formatApprovalNumber(approval.number)}
              </span>
              before {new Date(approval.expiresAt).toLocaleTimeString()}.
            </p>
          )}
          {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => void approve()} isLoading={busy}>Approve device</Button>
            <Button variant="secondary" onClick={deny} disabled={busy}>Deny</Button>
          </div>
        </section>
      )}
    </div>
  );
}
