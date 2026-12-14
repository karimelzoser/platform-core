# Billing / Metering

Workstream 14 (queue item 14), first increment: typed plans and
entitlements, tenant subscription state, quota enforcement at the
metered entry points, cost closure on the usage ledger, and period
invoices as records. Background contracts live in
`docs/USAGE_METERING_ANALYTICS.md`; this document describes what is
implemented.

## Honesty rules

- **No payment provider is integrated and nothing charges anyone.**
  There are no provider credentials. An invoice reaching `paid` records
  a manual confirmation (optional external reference) that payment was
  received outside the platform.
- Money is integer minor units with an explicit currency everywhere.
  Amounts of different currencies are never added, converted or mixed
  in one invoice.
- Usage comes only from the canonical append-only ledger
  (`platform.usage_records`). Billing never invents usage by querying
  operational tables, and a meter with no configured price records no
  cost rather than a fabricated zero.

## Plans and entitlements

The plan catalog is versioned in code (`@platform/billing`,
`PLAN_CATALOG_VERSION = 1`): `starter` (USD 49/month), `growth`
(USD 149), `scale` (USD 399). Each plan carries feature flags
(`campaigns`, `ai_operators`, `custom_data`, `analytics`, `api_access`,
`priority_support`) and per-meter quotas: included quantity per monthly
period, overage price in minor units, and the overage policy
(`allow_overage` = extra use is charged on the invoice; `hard_stop` =
the action is refused with a plain message). Quota meters:
`ai.operator.run`, `ai.tool.call`, `campaigns.recipient.queued`,
`automation.run`, `messaging.provider_message.accepted`. Starter
hard-stops operator runs, campaign recipients and provider messages;
growth/scale allow charged overage. Changing prices or quotas means
publishing catalog v2; stored subscriptions/invoices record the
catalog and plan version they were priced under.

Feature flags are exposed in the overview API/UI; server-side feature
gating per module is not wired yet (quota enforcement below is).

## Subscriptions

One current subscription row per tenant (`billing.subscriptions`,
migration `0059`): plan, status (`trial` / `active` / `past_due` /
`cancelled`), current period. A tenant with no row is on the **implicit
trial** — starter plan, calendar-month period — until the first
billing command creates the row, so existing tenants are never
hard-stopped by a missing row. A stored period rolls forward by whole
months when read, so an untouched subscription always has a current
period. Transitions: trial → active/cancelled, active →
past_due/cancelled, past_due → active/cancelled, cancelled → active;
anything else is rejected with a typed error. A cancelled subscription
blocks metered work (`subscription_cancelled`); past_due is a grace
state and still runs.

Plan change, subscription status change and invoice issue/void/
mark-paid are canonical HIGH commands (`billing.manage`) that park for
second-person approval, with audit + outbox events
(`billing.plan.changed`, `billing.subscription.status_changed`,
`billing.invoice.issued/paid/void`). A plan change starts a fresh
period today and activates a trial/cancelled subscription; there is no
proration yet. Reads require `billing.read`. Both permissions already
existed in the 0002 catalog/templates; 0059 backfills instantiated
system roles.

## Metering cost closure

Usage rows now carry estimated provider cost where a price is actually
configured, as exact major-unit decimals with `cost_state = ESTIMATED`:

- `ai.operator.run`: the run's `estimated_cost_minor` + currency.
- `campaigns.recipient.queued`: the campaign's configured
  per-recipient cost (zero still means "not configured" → `NONE`).

`ai.tool.call`, `knowledge.*`, `automation.run` and the provider-action
meters have no configured unit price, so their rows stay cost-free
(`NONE`) — the plan overage price is a charge price, not a provider
cost, and is never written as one. `messaging.provider_message.accepted`
has a meter definition and a plan quota but still no writer; provider
message metering remains owed (see Remaining).

Analytics ROI was adjusted in the same change: its usage-ledger cost
line excludes `ai.operator.run` and `campaigns.recipient.queued`
because their dedicated operator/campaign lines count the same cost —
no double-counting (see `docs/ANALYTICS.md`).

All usage writes keep their deterministic idempotency keys and
`ON CONFLICT DO NOTHING`, so replays never double-count or
double-charge. Usage records remain append-only (runtime role has no
UPDATE/DELETE).

## Quota enforcement

One shared service (`BillingQuotaService`) checks the current period's
ledger usage against the plan quota before metered work runs:

- AI tool calls (`ai.tool.call`, dry-runs included — they meter),
- AI operator runs (`ai.operator.run`, after kill-switch/cap gates,
  before knowledge search or model spend),
- campaign launch (the whole frozen pending-recipient count, checked
  before the HIGH launch command parks or executes, so a hard stop
  fails up front instead of mid-dispatch; usage is still written per
  recipient queued).

Within quota or permitted overage: the action runs. Hard stop: a typed
`BillingError` (`quota_exceeded`, HTTP 402) with a plain message naming
the plan, the limit and the upgrade path — never a silent drop.
Crossing 80% or 100% of the included quantity records a
`billing.quota.warning` outbox event, deduped per meter/period/
threshold, including when the crossing request is the one refused.
Meters outside the plan catalog are always allowed. Known limits:
concurrent checks can both pass a hard-stop boundary (the ledger and
invoice math stay exact; the boundary is not a lock), an idempotent
tool-call replay still passes the quota gate first, and operator runs
blocked by kill-switch/OFF gates record usage without a quota check
(existing metering semantics).

## Invoices

Period invoice generation (`POST /v1/billing/invoices`, MEDIUM — a
draft charges nobody) builds lines from the plan fee plus metered
overage above the included quantities, read from the usage ledger for
the period (default: current period; explicit periods up to 92 days).
Trial subscriptions get a zero plan-fee line stated as waived; overage
is still charged. Fractional quantities round half-up to the minor
unit; integer meters are exact. One non-void invoice per tenant per
period (partial unique index); voiding frees the period for a corrected
invoice. Numbers are `INV-000001` style from a per-tenant sequence,
unique per tenant. States: `draft → issued → paid`, `draft/issued →
void`; paid and void are terminal; invalid transitions are rejected.
Issue/void/mark-paid are HIGH and park. Invoice lines are immutable
(no UPDATE grant) and invoices/subscriptions cannot be deleted by the
runtime role. JSON API + UI view only; no PDF export yet. An invoice
prices under the subscription's plan at generation time — generating
for an old period after a plan change prices at the current plan
(snapshot fields record what was used).

## API and UI

- `GET /v1/billing/overview` — subscription, current plan, catalog,
  per-meter usage vs quota, other recorded usage, payment-collection
  note.
- `GET /v1/billing/invoices`, `GET /v1/billing/invoices/:id`.
- `POST /v1/billing/plan/change`, `POST /v1/billing/subscription/status`,
  `POST /v1/billing/invoices`, `POST /v1/billing/invoices/:id/issue|void|mark-paid`
  (idempotency key required; HIGH ones accept `x-approval-id` on replay).

`/billing` (Platform nav) shows the current plan and period, usage vs
included bars with plain policy text, the plan table with approval-parked
change buttons, and invoices with detail lines and issue/void/mark-paid
actions. English plain words with Arabic labels for plan/meter/section
names; existing design-system buttons only (no white buttons).

## Data model

Migration `0059_billing.sql`: `billing.subscriptions`,
`billing.invoices`, `billing.invoice_lines`,
`billing.invoice_sequences` — all tenant-owned with `tenant_id`, FORCE
RLS, tenant-qualified FKs/indexes. Migrator probe:
`table billing.subscriptions`. Rollback: drop the `billing` schema
objects; the permission backfill is additive and safe to leave.

## Remaining (honest list)

- Payment provider integration (checkout, webhooks, refunds/credits)
  — blocked on provider selection and credentials; `paid` is manual
  confirmation only until then.
- Dunning: past_due is a manual state; no retry schedule, grace
  automation or suspension job.
- Tax/VAT: no tax lines, rates or jurisdiction handling.
- Proration: plan changes start a new period; mid-period upgrades are
  not prorated or credited.
- Provider message metering writer (`messaging.provider_message.accepted`)
  and quota checks at messaging/automation entry points (automation
  runs are metered in the worker, which has no quota gate yet).
- Server-side feature-flag gating per module.
- PDF/email invoice delivery; usage-based price books per tenant;
  multi-currency plans (catalog is USD-only); finalized provider-cost
  reconciliation (`cost_state = FINALIZED` unused).
- Live database evidence (RLS, unique indexes, sequence) is owed to CI
  with a real PostgreSQL; unit tests fake the store port.
