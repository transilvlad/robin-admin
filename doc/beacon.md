# Robin Beacon

![Robin Beacon — Sign-in approvals and alerts](splash-beacon.svg)

Robin Beacon keeps a user's current public network address known to Fleet host
security. It is separate from the server-side [Robin Agent](agent.md): it runs on each
user's Windows, macOS, or Linux computer. A known address classifies sign-ins
and, with an [SSH access](host-security.md#ssh-access) grant, admits SSH on
gated hosts.

## Install and sign in

Download the portable archive for your platform from **Profile → Get Robin
Beacon** in your Robin Admin server. The page shows the release version
advertised by that server and links to its configured release source. Verify
the archive using the linked SHA-256 checksums. Extract it to a writable,
permanent location; moving it later can break start at login. No installer is
required.

- **Windows:** run the extracted `robin-beacon-windows-*.exe`.
- **macOS:** move `Robin Beacon.app` out of the archive and open it.
- **Linux:** run the extracted `robin-beacon` binary. The desktop entry and icon
  are optional: they expect the binary in `PATH` and the icon installed under
  the user's desktop icon directory.

Windows and macOS binaries are not yet signed by a platform publisher or
notarized. SmartScreen or Gatekeeper may warn or block their first launch.
Verify that the archive came from the expected release before using the OS
option to run an unrecognized app. On Linux, a StatusNotifier/AppIndicator tray
and one of `zenity`, `matedialog`, or `qarma` are needed for the tray and
dialogs; GNOME may need an AppIndicator extension.

Choose **Sign in**, enter the Robin Admin URL, and approve the device in the
browser. You sign in to Robin Admin itself; Beacon never receives your
password. HTTPS is required except for loopback development servers.
The tray provides status, an immediate address refresh, profile access,
start-at-login, sign-out, and quit.

Desktop notifications are optional. Enable **Desktop notifications** in the
tray to receive a notification when a known address changes, an update fails,
or a failed update recovers. Routine heartbeats do not generate notifications.
The setting is saved for your operating-system user and can be turned off from
the tray at any time. On Linux, notifications require a desktop notification
service on the session D-Bus. On Windows, enabling notifications creates a
per-user Start Menu shortcut; no installer is required. The shortcut remains
if notifications are turned off and can be removed manually. Windows
notifications use the system PowerShell. If Windows notifications are off,
Beacon offers to open the relevant Windows settings.

Administrators also see **Robin Admin alerts** in the tray once an
administrator has added a **Robin Beacon** destination under
**Administration → Alerts** (see [Service alerts](alerting.md#robin-beacon)).
When enabled, Beacon keeps one waiting request open and shows failures,
recoveries, and test alerts, independently of **Desktop notifications**. If
more than three alerts arrived while the device was offline or Beacon was not
running, it shows one summary with the latest alert instead. Enabling the
setting starts from current alerts rather than replaying older ones. The item
is hidden for users without the admin role, and the server sends their
devices no alerts.

### Sign-in approvals

Apps connected to Robin Admin with an API key can ask you to approve a sign-in
(see [Sign-in approvals](api.md#sign-in-approvals)). Beacon opens a dialog with
the app's name, your account and the address and time of the sign-in. Type the
six-digit number the sign-in page shows and choose **Approve**. A wrong
number, **Deny** or closing the dialog denies the sign-in; **This wasn't me**
denies it and alerts administrators. The first answer from any of your devices
counts, and the dialog closes on your other devices. Requests expire after 2
minutes. Only the tray app answers approvals, not `--headless`. When Beacon
cannot show the dialog it says so; answer on another device or sign in again.

Administrators can also require approval for Robin Admin's own sign-ins and for
new Beacon devices; see
[Sign-in approval in Robin Beacon](authentication.md#sign-in-approval-in-robin-beacon).

**Quit** does not revoke the device or invalidate its address; the existing
lease expires normally. **Sign out** first revokes the device and immediately
expires its addresses. If revocation cannot reach the server, Beacon remains
signed in and reports the error. Users can also revoke their devices in
**Profile → Devices**; administrators can revoke any device under
**Administration → Security → Robin Beacon**.

On Windows and macOS the device credential is stored in the system credential
manager or keychain. Linux uses Secret Service when available and otherwise
warns before using a private `0600` credential file in the user's configuration
directory. A failure to remove an inaccessible keyring entry is reported and
cleanup is retried rather than restoring that older credential.

For a machine without a tray, run the following on first sign-in:

```sh
robin-beacon --headless --server https://your-robin-admin.example
```

The browser approval must run on the same machine as Beacon because its
callback listens on loopback. `--sign-out` revokes the stored device. Stopping
a headless client, like quitting the tray, leaves the current lease in place.

## Address policy

Administrators can enable Beacon, set the lease from 15 minutes to seven days
(default two hours), configure IPv6 prefix length, select the update source,
and decide whether disabling or deleting a user immediately expires their
addresses. Disabling or deleting a user always revokes their devices. Turning
Beacon off stops enrollment and renewal but does not immediately revoke
existing leases.

The server records the address it observes, not an address supplied by the
client. Configure trusted reverse proxies correctly so forwarded client IPs
are accepted only from those proxies. The global and account CIDR restrictions
still apply to enrollment and heartbeats. If the observed address is a trusted
proxy, loopback, link-local, or otherwise unusable, the heartbeat is rejected.
Beacon attempts IPv4 and IPv6 separately when the server is reachable by both.

Each address family has its own lease. A changed network expires the previous
lease and records a new one; other devices sharing the same NAT remain
independent. IPv4 uses `/32`. The default IPv6 `/64` treats the **entire
subnet** as known, including other devices on that subnet; choose `/128` for
individual-address classification or another prefix appropriate to the
network. Historical events retain the classification valid when they occurred.

## Verified updates

When enabled, Beacon checks for the exact newer release version advertised by
its Robin Admin server. A build or server that does not advertise an exact
release version does not update automatically. Beacon verifies the Ed25519
signature and SHA-256 checksum before staging a binary; select **Restart to
update** to install it. A failed startup restores the previous executable.
The install directory must be writable. Platform publisher signing and
notarization are separate from this update signature.

On macOS, an update replaces the executable inside the existing app and
re-signs the bundle ad hoc. The original bundle icon and metadata remain until
the app is replaced from a newer archive.

The default update source is the GitHub release URL. An HTTPS mirror must serve
`download/<version>/SHA256SUMS.beacon`, `SHA256SUMS.beacon.sig`, and the
matching raw `robin-beacon-<platform>-<architecture>` binary. The signed
checksum manifest begins with `# robin-beacon-version: <version>`, binding it
to the server-advertised version. A mirror cannot select a different version
or downgrade the client.

## Release maintainer setup

Before tagging a release, generate one Ed25519 signing key **outside the
repository** on a trusted machine:

```sh
cd beacon
go run ./cmd/beacon-sign -generate "$HOME/robin-beacon-update.key"
```

The command prints the base64 public key and writes the base64 private key to
the new file. Configure the repository Actions variable
`BEACON_UPDATE_PUBLIC_KEY` with the printed public key and the Actions secret
`BEACON_UPDATE_SIGNING_KEY` with the private file's contents. Keep an offline
backup of the private key; never commit or publish it. The release workflow
refuses missing, invalid, or mismatched keys, builds portable packages with the
Beacon logo, signs version-bound checksums, scans the binaries, and records
GitHub build provenance.

Released clients pin the public key. Changing it without a planned key
transition prevents existing clients from accepting later updates; those
clients need a separately trusted reinstall. Never replace a lost key
silently.

## Troubleshooting

- **No tray or dialogs on Linux:** install the tray integration and a supported
  dialog program listed above; check the desktop session's D-Bus availability.
- **Address does not update:** open **Check status** for the last error. Check
  network access, the account and global CIDR policies, trusted proxies, and
  whether Beacon remains enabled.
- **Notifications do not appear:** enable them in the Beacon tray and check
  your operating system's notification settings. On Linux, check that the
  desktop notification service and session D-Bus are running; **Check status**
  shows any notification delivery error. If Beacon was moved on Windows,
  update or remove its old Start Menu shortcut.
- **Updates do not appear:** check the advertised release version, HTTPS
  mirror, embedded signing key, and write permissions on the executable.
- **A device was lost:** revoke it in Profile or have an administrator revoke
  it. Its known addresses expire immediately.
