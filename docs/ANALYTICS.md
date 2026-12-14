# Analytics / ROI

Workstream 13 (queue item 13), first increment: typed metric definitions, a
tenant-scoped query API, an ROI view computed only from recorded cost and
recorded attributed outcomes, and a plain `/analytics` page. Background
contracts live in `docs/USAGE_METERING_ANALYTICS.md`; this document describes
what is implemented.

## Honesty rules

- Analytics computes from real recorded rows only. Nothing is invented,
  backfilled, or estimated to fill a gap.
- A count with no rows is a recorded zero. An average, rate, or money metric
  with no sample is `null` and the UI says "No data recorded".
- Money is never summed across currencies. Multi-currency results carry a
  per-currency breakdown and a null headline total.
- Estimates are labelled estimates, with the method stated (see ROI below).
- Overlapping outcome views (order value, campaign-attributed value,
  recovered value, won-deal value) are shown separately and never added
  together.

## Metric definitions

Definitions are typed and versioned in `@platform/analytics`
(`METRIC_DEFINITIONS`): key, version, category, plain English and Arabic
names, plain-words description, source table, timestamp field, aggregation
(`count`/`sum`/`average`/`rate`), unit (`count`/`minutes`/`percent`/
`money_minor`), and an estimate flag. `validateMetricDefinitions` rejects
duplicate keys, missing EN/AR names, and unit/aggregation mismatches. A
metric key is never reused for a different meaning; an incompatible change
bumps the version.

Core set (28 metrics, all grounded in tables written by shipped modules):

- Support: conversations started, messages received/sent, tickets opened,
  tickets resolved, average first response (tickets only, minutes), SLA met
  rate (met ÷ met+breached from `tickets.sla_events`).
- Campaigns: sent, delivered, read, clicked (recorded click events;
  provider click receipts are not ingested yet, so zero is legitimate),
  failed, distinct attributed orders, attributed value.
- Commerce: orders placed (non-draft, cancelled included and also counted
  separately), orders cancelled, order value (confirmed/closed only — order
  value, not collected cash), refunds paid (succeeded only).
- Recovery & sales: orders recovered, recovered value, deals won, won deal
  value (recorded deal value, not invoiced revenue).
- Automation & AI: automation runs, automation success rate (completed ÷
  terminal), AI operator runs, AI handovers, AI operator estimated cost.
- Shipping: shipments delivered.
- Usage by meter (dynamic, from `platform.usage_records`): quantity,
  previous-period comparison, record count, and recorded cost by currency
  split estimated/finalized. Meters with no recorded cost say so.

Deliberately excluded because the source data does not exist yet:

- Campaign replies — no reply timestamp is recorded on recipients/events.
- Conversation first-response time — only tickets record
  `first_response_at`.
- Hours saved / revenue uplift — no defensible method or baseline yet.
- Funnels, cohorts, retention — need event-sequence projections (below).

## API (`/v1/analytics`, requires `analytics.read`)

- `GET /definitions` — the typed metric definitions.
- `GET /overview?from&to&granularity` — every metric with exact total,
  previous-period total and delta, sample sizes, per-currency breakdowns,
  zero/null-filled bucket series, usage by meter, and the ROI result.
- `GET /metrics/:key?from&to&granularity` — one metric, same shape.
  Unknown key is 404.
- `GET /roi?from&to` — ROI only.

Range rules (strict; nothing is silently corrected):

- `from`/`to` are given together or both omitted (default: last 30 UTC
  days, date-aligned, ending tomorrow). Date-only (`YYYY-MM-DD`, real
  calendar dates only) or ISO timestamps with timezone.
- `from < to`, maximum range 366 days.
- `granularity` is `day`, `week` (Monday-start), or `month`; day is limited
  to 92 days. Omitted granularity defaults by range length.
- Unknown query parameters are 400. Bad range/granularity is 400.
- Previous period is the same-length window immediately before `from`.
  Delta is null when the previous period is zero/absent and current is not
  (never infinity, never a fabricated percentage).
- Bucketing is UTC. Buckets at the range edges are clipped to the range;
  totals are always exact for the requested window.

Tenant isolation: every aggregation query carries an explicit
`tenant_id = <caller tenant>` predicate and runs inside the tenant
transaction, so PostgreSQL RLS is a second boundary. Metric SQL fragments
come from a fixed allowlist keyed by metric key; caller input only reaches
SQL as bound parameters.

## ROI

Cost side (per currency, recorded lines only):

- Usage-ledger cost (`platform.usage_records.estimated_cost`, major units),
  split estimated vs finalized. Since the billing increment, operator-run
  and campaign-recipient usage rows carry their estimated cost; those two
  meters are excluded from this line because their dedicated lines below
  already count the same cost (see `docs/BILLING.md`). Other meters still
  record no cost, and `uncostedUsageRecords` reports how many usage
  records have none.
- AI operator estimated cost (`ai.operator_runs.estimated_cost_minor`) —
  an estimate; runs without a recorded cost are excluded.
- Campaign recipient cost (`campaigns.recipients.provider_cost_minor`,
  frozen from the configured per-recipient cost at queue time) — a
  configured estimate. Zero means "no cost configured", not a free send,
  and is excluded.

Operator and campaign costs now exist in two places (their operational
rows and their usage-ledger rows); the usage-ledger line excludes those
two meters so total recorded cost stays their sum without double-counting.
If a future writer starts recording another cost in two places, this
method must change before the numbers can be trusted.

Outcome side: order value, campaign-attributed value, recovered value, and
won-deal value as separate lines, plus the attributed-orders union —
distinct orders with a recorded campaign attribution or a recorded recovery
in the period, valued at recorded order value, each order counted once.
Attribution/recovery time places an order in the period; the order itself
may have been placed earlier.

A per-currency net and value-per-cost ratio are shown only when recorded
cost and attributed value both exist in that currency. Otherwise the
result is `insufficient_data` with plain reasons (no recorded cost, no
attributed orders, or currency mismatch). No attribution is fabricated and
no hours-saved claim is made.

## Materialisation decision

No rollup/projection table in this increment. Direct aggregation over the
operational tables keeps numbers exact, avoids rebuild/drift machinery,
and the bounded range (≤366 days, ≤92 day-buckets) keeps query cost
predictable. Migration `0058_analytics_indexes.sql` adds the tenant+time
indexes the aggregations need where existing indexes do not cover them
(operator runs and usage records were already indexed), and backfills
`analytics.read` onto instantiated system roles (the permission and role
templates already exist from 0002). Rollback is dropping the
`analytics_*` indexes. A projection layer should be added only with
measured query cost at realistic volumes, as an idempotent rebuildable
consumer of canonical events/usage per `USAGE_METERING_ANALYTICS.md`.

## UI

`/analytics` (Platform nav): period picker (7/30/90 days, one click),
headline KPI cards with plain EN/AR names and previous-period delta, an
inline-SVG bar trend for a selectable metric (no chart library), ROI
section with explicit not-enough-data states, usage-by-meter list, and all
metrics grouped by category. Empty states say plainly that nothing was
recorded; missing averages/money say "No data recorded", never zero.

## Remaining (honest list)

- Exports (CSV/JSON) behind `analytics.export`, and scheduled reports.
- Attribution models beyond the stored per-attribution method (first/last
  touch policy, cross-channel dedupe, confidence), campaign reply/click
  receipt ingestion, conversation first-response recording.
- Funnels, cohorts, retention, per-operator/per-campaign/per-agent
  breakdowns and drill-downs.
- Projection/rollup tables with idempotent rebuilds if measured query cost
  requires them; performance evidence at realistic volumes.
- Finalized provider-cost reconciliation (invoices) so cost lines stop
  being estimates; currency conversion policy for cross-currency ROI.
- Live database/RLS and browser proof in CI (this increment was validated
  with unit tests and builds only).
