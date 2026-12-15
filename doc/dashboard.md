# Dashboard

The dashboard is a **fleet-first operational landing page**. It prioritizes live fleet activity, protection pressure, and which services need attention, rather than duplicating queue-specific detail.

See [Refreshing views](view-refresh.md) for automatic refresh intervals, saved
view preferences, and behaviour while a tab is hidden or a request fails.

## Data model

```mermaid
flowchart LR
  DashboardPage["Dashboard.tsx"] --> Local["/api/dashboard"]
  DashboardPage --> Fleet["/api/dashboard/fleet"]
  Local --> MailboxCounts["Mailbox / alias summary"]
  Fleet --> Throughput["Fleet throughput"]
  Fleet --> Protection["Protection pressure"]
  Fleet --> Attention["Attention board"]
  Fleet --> Capacity["Capacity peaks"]
```

## Main sections

### Operational snapshot

Quick-link cards into the parts of the app operators open most often, alongside high-level mailbox/admin counters.

### Fleet throughput

Shows the current 24-hour fleet movement:

- received
- delivered
- rejected
- average memory / CPU
- at-risk service count
- top service by live activity

### Top services

Highlights the busiest services while still keeping unhealthy ones visible so the page remains operationally honest.

### Fleet attention

This area groups the operational signals that usually need attention first:

- **Protection pressure (24h)**: rejection mix across RBL, spam, virus, and DoS categories
- **Services needing attention**: the services most likely to need intervention first
- **Capacity peaks**: memory/CPU hot spots across enabled services

### Telemetry hosts

When Telemetry is on, a card counts the hosts that sent metrics in the last seven days as reporting or silent (no sample for 15 minutes), lists the silent ones and links to **Telemetry -> Sources**. Like other cards it can be hidden under **Customize**.

## Intentional product choices

- The Robin card counts the queue by state, from Robin's queue information, and the rows each node owns, from the `robin_queue_rows` metric. Every node sharing a queue reports the whole queue, so the card shows one report rather than a sum: one of the counted Robin's queue, by the queue ID Robin reports in `robin_queue_info`, as Robins on separate queues report only their own. With Robins too old to report a queue ID, it shows one that names the counted Robin's node.
- Queue items and actions belong on the **Queue** page.
- The page stays focused on current fleet health rather than duplicating queue detail.

## Refresh behavior

Dashboard data is fetched on load and refreshed when the page reloads; it is designed as a current operational snapshot, not a live streaming console.
