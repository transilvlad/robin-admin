# SSH gate end-to-end test

Runs Robin Admin, PostgreSQL, a host with sshd and the agent built from
source, and three clients on a dual-stack Docker network:

| Client | Role |
| --- | --- |
| `client-a` | Granted during the test |
| `client-b` | Never granted |
| `client-c` | Break-glass |

```sh
agent/test/ssh-gate/run.sh
```

It checks who can connect, that revoking a grant keeps open sessions, that
overlapping grants work, that the gate opens when the agent stops, when Robin
Admin is unreachable or when the access list can't be built, and that turning
the gate off removes its table. Grants are written straight to the database.

It needs Docker with IPv6 networks, takes about ten minutes, and removes its
containers, volumes and images when it ends. Set `KEEP=1` to leave them
running for inspection, then remove them with
`docker compose -f agent/test/ssh-gate/compose.yaml down --volumes --rmi local`.
It doesn't run in CI.
