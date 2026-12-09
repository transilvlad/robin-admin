# Robin Beacon protocol v1

`protocol.schema.json` defines the browser approval and device exchange requests
and their responses, the heartbeat request and response, the event
long-poll response (`GET /api/beacon/events?alertsAfter=<cursor>&approvals=<ids>&wait=<seconds>`),
and the approval answer (`POST /api/beacon/approvals/:id`). Validate the appropriate
definition, such as `protocol.schema.json#/$defs/heartbeatResponse`; the root
schema is a container for the individual message schemas.

The browser sends the authorization request with its session and CSRF token.
The callback must use the exact requested loopback URL and return the same
state. The client exchanges the short-lived code with its PKCE verifier.
Device tokens are valid only on the Beacon endpoints. See
[Robin Beacon](../../doc/beacon.md) for lifecycle and operational details.
