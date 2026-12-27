# Robin Beacon

![Robin Beacon — Sign-in approvals and alerts](../doc/splash-beacon.svg)

Robin Beacon is a desktop tray app for Windows, macOS and Linux. It keeps your current public address known to [Robin Admin](../README.md) when you change networks. Where enabled, you can review a sign-in request, match the number shown in your browser and approve or deny it. Optional service alerts bring incidents and recoveries to your desktop.

Download Beacon from **Profile → Get Robin Beacon** in Admin. Verify the archive, extract it to a permanent location and sign in on the same computer. Follow the [installation and operations guide](../doc/beacon.md) to choose notifications. Access to a gated SSH host requires a separate [SSH grant](../doc/host-security.md#ssh-access). For server metrics and commands, use [Robin Agent](../agent/README.md).

To ship Beacon under your own name, icon and signing certificate, see [Build your own Beacon](../doc/beacon.md#build-your-own-beacon).

## Testing

With Go 1.27, run the checks from this directory.

```sh
go test ./...
go vet ./...
```
