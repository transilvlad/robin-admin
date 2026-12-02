# Refreshing views

Operational views use a common **Auto refresh** selector: **Off**, **30s**,
**1m**, or **5m**. **Refresh now** fetches data immediately, including when
automatic refresh is off. The indicator shows the last successful refresh;
a failed refresh keeps previously loaded data visible with an error.

## Defaults

| View | Initial interval |
| --- | --- |
| Dashboard, Fleet services and metrics, service metrics, agents, Monitoring, issues, log health and alerts | 1 minute |
| Host security, telemetry sources, log sources, monitoring locations | 5 minutes |
| Logs Search, Explore, recent service logs, queues, reporting overview, telemetry rule settings | Off |
| Telemetry dashboards | Dashboard default, or Off if none is set |

An interval controls how often the browser reads data. Collection, ingestion,
check execution and alert evaluation retain their own server-side schedules.
Refreshing the browser more frequently does not create newer samples.

## Remembered choices

Refresh intervals are saved separately for each account and section in this
browser. Telemetry dashboards have individual preferences. Explicit time ranges
and refresh intervals in a link take precedence over saved choices, including
an explicit `refresh=0`. Restored ranges and intervals are included in the URL
so copied Logs and Telemetry links describe the view being displayed.

Service metric tabs and time windows, Fleet Metrics filters, and Monitoring tabs
and filters are also remembered. Pagination and bulk selections remain temporary.
Preferences do not synchronise between browsers. When browser storage is blocked,
the controls continue to work for the current visit.

## Pausing and failures

Automatic refresh pauses in hidden browser tabs. On return, an enabled view
fetches once if its interval has elapsed. Requests within a view are serialised;
a slow response cannot build up overlapping polls. Navigating to another service
or query discards obsolete responses.

Fixed historical time ranges pause automatic refresh. Operational editors pause
their surrounding view while being edited, and queues pause while messages are
selected. Manual refresh remains available. Configuration forms retain their
own save and reload flows.

The recent service log viewer has separate controls for fetching and scrolling.
**Auto refresh** reads new log output; **Follow latest** scrolls to the end after
a read. Turn following off to inspect older lines without automatic scrolling.
The line count and following choice are saved per service type.

Public status pages and internal capability/availability probes have their own
refresh schedules. Federated modules control their own views.
