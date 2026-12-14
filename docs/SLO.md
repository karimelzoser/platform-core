# Service-level objectives (SLOs)

Queue item 21 foundation. Plain words first: an SLO is the level of
service we promise ourselves to hold, measured from the metrics that
already exist (docs/OBSERVABILITY.md). The typed source of truth is
`packages/observability/src/slo.ts`; this document explains it, and
`ops/prometheus/alerts.yml` carries the burn-rate alerts derived from
it (a unit test fails if the numbers drift apart).

These are starting targets for a platform without production traffic
history. They are deliberately attainable — 99.9% monthly, not
99.99% — so the error budget is a real management tool instead of a
permanently red dashboard. Tighten only with measured evidence.

## The objectives

All windows are rolling 30 days.

| Surface           | Promise                                                                                           | Availability | Latency / lag  | Measured by                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------- | ------------ | -------------- | ------------------------------------------------------------------------ |
| API reads         | Operator reads (inbox, customers, tickets, analytics) succeed and feel instant                    | 99.9%        | p95 ≤ 0.5s     | `platform_http_requests_total`, `platform_http_request_duration_seconds` |
| Command execution | State-changing commands through the canonical path succeed (business rejections are not failures) | 99.9%        | p95 ≤ 1s       | `platform_command_duration_seconds{status}`                              |
| Webhook ingress   | Provider webhooks are accepted, persisted and acknowledged quickly; processing is async           | 99.9%        | p99 ack ≤ 2s   | webhook route series + `platform_webhook_deliveries_dead`                |
| Campaign dispatch | A scheduled batch starts dispatching close to its scheduled time                                  | 99.5%        | p95 lag ≤ 300s | outbox age gauge + recipient `sent_at` vs `scheduled_at`                 |
| Automation runs   | Due runs start advancing instead of accumulating                                                  | 99.5%        | p95 lag ≤ 120s | `platform_automation_runs_due`, processor duration                       |

99.9% over 30 days allows about 43 minutes of full outage, or the
equivalent in partial errors (0.1% of requests failing). 99.5% allows
about 3.6 hours equivalent. That allowance is the **error budget**:
while budget remains, shipping features is fine; when it is nearly
gone, reliability work takes priority over new features until it
recovers. That trade-off is the whole point of writing the numbers
down.

## Error-budget burn alerts

Burn rate = how fast the budget is being spent compared with "exactly
on target". Burn 1 spends the budget exactly over the window; burn
14.4 spends a 30-day budget in about 2 days.

- **PlatformApiErrorBudgetFastBurn** (page): API 5xx fraction above
  1.44% (14.4 × the 0.1% budget) over both 1h and 5m. Something broke
  badly and recently. First checks are the same as
  PlatformApiHighErrorRate in docs/OBSERVABILITY.md.
- **PlatformApiErrorBudgetSlowBurn** (ticket): 5xx fraction above
  0.60% (6 × budget) over both 6h and 30m. Not an emergency yet;
  investigate the same working day before it becomes one.

The existing threshold alerts (5% errors, p95 > 1s, queue ages) stay:
they catch acute breakage and stuck queues that burn alerts, which
only watch the API error fraction, cannot see. Campaign/automation
lag is alerted through the queue-age rules today; a true lag-burn
alert needs a lag histogram that does not exist yet (see unknowns).

Caveat: at very low traffic the error fraction is noisy — one failure
in a quiet hour can look like a burn. The multi-window confirmation
(1h **and** 5m) dampens this, and the 5% acute alert remains the
page-worthy signal until real traffic volume justifies tuning. Add a
minimum-traffic guard when production request rates are known.

## What is not yet measured (honest unknowns)

- No production traffic history exists yet, so no target above is
  validated against reality; the first month of real traffic is the
  calibration period.
- Campaign dispatch lag and automation start lag have queue-depth/age
  gauges but no per-event lag histogram, so their p95 objectives are
  tracked by proxy (queue age alerts + analytics), not directly.
- Per-tenant SLOs do not exist: metrics carry no tenant labels by
  design (cardinality + privacy), so one tenant's bad day is visible
  in logs/audit, not in these aggregates.
- Webhook ack latency shares the HTTP histogram with other routes;
  route-group labels separate it, but no dedicated ack SLO alert is
  wired yet.

## Changing an SLO

Edit `packages/observability/src/slo.ts`, update this table, and
update the derived thresholds in `ops/prometheus/alerts.yml` — the
drift-guard test in `@platform/observability` enforces the last step.
Record why in the commit message; silently loosening a target to make
a dashboard green defeats the purpose.
