# Durable Workflows

Temporal workflow code must be deterministic. Activities own database I/O,
retries, and timeout classification. Workflow IDs are deterministic where an
external side effect is duplicate-sensitive.

Canonical path rules (ADR 0004): PostgreSQL is canonical business state and
Temporal only coordinates. Only IDs and a committed-event reference enter
workflow history. Every domain mutation goes through `CommandExecutor`
(RBAC/OPA/idempotency/audit/outbox) inside an activity; provider calls happen
after commit through typed connectors, never from workflow code and never
inside a database transaction. There is no parallel business database.

## Implemented families (workstream 3, first increment)

| Family    | Workflow                   | Task queue              | Trigger (committed outbox event)                                                | Activities (canonical command)                                                                             | Human control                                                             |
| --------- | -------------------------- | ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Recovery  | `recoveryExpiryWorkflow`   | `platform-recovery-v1`  | `recovery.opportunity.created` starts; `recovery.opportunity.recovered` signals | `recoverySnapshot`, `expireRecovery` (`recovery.execute`)                                                  | `refreshRecovery` signal, `recoveryCoordinationState` query, cancellation |
| Campaigns | `campaignScheduleWorkflow` | `platform-campaigns-v1` | `campaigns.campaign.scheduled` starts; launched/paused/resumed/cancelled signal | `campaignSnapshot`, `markCampaignRunDue` (records due only; launch stays the approval-gated human command) | `refreshCampaign` signal, `campaignCoordinationState` query, cancellation |

Both orchestrators (`apps/worker/src/*-orchestrator.ts`) consume the
`PLATFORM_EVENTS` JetStream stream through durable consumers, verify the
event against the committed outbox row and canonical workflow ID, verify a
snapshot, and only then start/signal. Event payloads are never trusted as
state.

Not yet workflow families (still polling processors or nothing; workstream 3
remainder): integration backfill/reconciliation, order
confirmation/shipping/delivery rescue, returns/refunds, ticket SLA
(polling processor), provider actions (lease-claimed processor),
conversation operator/automation (workstream 4), organization onboarding.

## Shared policy (`apps/worker/src/workflow-policy.ts`)

One dependency-free, deterministic module owns activity options, terminal
statuses, deadline arithmetic, the signal-history guard, and error
classification. Workflow code imports only this module plus types.

- **Activity options** (`standardActivityOptions`): `snapshot`/`command`
  profiles keep the bounds both families already ran with — 30s
  start-to-close, 10m schedule-to-close, 12 attempts, 1s→30s exponential
  backoff — so standardising changed no in-flight behaviour. These are short
  database operations; start-to-close already bounds a hung attempt, so they
  do not heartbeat. The `longRunning` profile (15m/2h, 20s heartbeat
  timeout, 5 attempts) is reserved for future minute-scale activities
  (backfill/reconciliation) and requires heartbeating via
  `withActivitySupport` (`apps/worker/src/activity-support.ts`, 5s cadence,
  no-op outside a Temporal activity context so direct orchestrator
  verification calls keep working).
- **Non-retryable errors**: activities classify failures into
  `ApplicationFailure` types. Deterministic faults — `InvalidWorkflowReference`,
  `WorkflowTenantMismatch`, `WorkflowOriginNotFound`,
  `WorkflowResourceNotFound`, `AuthorizationDenied`, `ApprovalUnavailable`,
  `ApprovalRequired` — stop immediately instead of burning 12 attempts.
  Transient faults (DB/NATS/OPA outage, idempotency-in-progress, not-yet-due
  clock skew) stay retryable; deterministic idempotency keys make the retry
  converge on the same committed result.
- **Duplicate starts**: workflow IDs are stored on the canonical row at
  creation; every start/signal-with-start uses `REJECT_DUPLICATE`
  (`apps/worker/src/coordination-support.ts`). Redelivered events resolve as
  success and can never restart a terminal history. Lifecycle events that
  arrive before the creation delivery converge via signal-with-start.
- **Signals / history growth**: refresh signals only bump a revision counter
  and re-snapshot canonical state. After 100 refreshes the workflow
  `continueAsNew` with the same reference, guarded by
  `patched('signal-history-guard-v1')` so pre-guard histories replay on their
  original code path. Future workflow changes follow the same rule: gate
  behaviour changes behind `patched(...)`, never edit history semantics in
  place.
- **Cancellation**: cancelling an execution interrupts timer/signal waits
  immediately (including a paused campaign). The workflow records `CANCELLED`
  in its queryable state and rethrows so Temporal marks the execution
  cancelled; canonical rows are untouched — expiry/due-marking remain
  commands, so a cancelled workflow never fabricates a business transition.
- **Queries**: each family exposes a coordination-state query returning the
  last canonical status observed. It is operational visibility, not state.

## Worker failure isolation (audit P1-7)

- **Processor supervisor** (`apps/worker/src/processor-supervisor.ts`): the
  seven polling processors (outbox, messaging webhooks, outbound, integration
  sync, webhook subscriptions, provider actions, ticket SLA) run
  independently. A throwing batch logs `worker_processor_failed`, backs that
  processor off exponentially (1s doubling to 60s), and never stalls or kills
  the others. SLA spacing is the supervisor's per-processor interval.
- **Orchestrator isolation**: a recovery/campaigns orchestrator that fails to
  start no longer kills the worker; it logs `orchestrator_start_failed` and
  the loopback `/health` endpoint reports that family `not_ready` (503) while
  processors keep running. `/health` also reports `processorsDegraded` and
  per-processor runs/failures/last error/next attempt.
- **Poison coordination events**: durable consumers cap at
  `COORDINATION_MAX_DELIVER` (8) deliveries. Earlier failures nak with a 5s
  delay and a structured log including the error; the final delivery logs
  `coordination_dead_letter` (family, stream sequence, delivery count, error)
  and terminates the message explicitly instead of silently dropping it. The
  committed outbox row remains the canonical evidence for reconciliation.
- **Stream retention**: newly created `PLATFORM_EVENTS` streams are bounded
  (90-day max age, 1 GiB max bytes); PostgreSQL, not the stream, is the
  archive. Existing streams keep their current config until an operator
  updates them — that update is an operations action, not done by the worker.
- **Stuck-items surface**: `GET /v1/operations/stuck-items`
  (`admin.settings.read`, tenant-scoped, RLS-bound) returns exact totals plus
  capped lists (50 each, `truncated` flag) of open dead letters, dead-letter
  and lease-stuck (>15m `RUNNING`) provider actions, and failed outbox
  events, plus the stale-pending (>60m) outbox count. Payloads are never
  exposed. It is read-only: remediation stays on the owning module's
  canonical commands. Cross-tenant operator aggregation belongs to the Admin
  Control Center (workstream 16) and needs a `SECURITY DEFINER` surface like
  the existing claim functions; it is not faked here.

## Proven vs owed

Proven by unit tests in this increment (no live Temporal server):
shared activity-option bounds and non-retryable classification, deadline and
terminal-status decisions, signal-guard threshold, heartbeat cadence and
no-context safety, duplicate-start/signal-with-start handling against a fake
client, nak vs dead-letter delivery handling, processor isolation/backoff/
recovery, and stuck-items permission denial before any DB access.

Owed to integration (CI Temporal/PostgreSQL/NATS stack, exact-head):
replay of pre-guard histories against the new workflow code, worker-restart
and Temporal-server-restart durability for both families (the existing
`tests/integration/recovery-workflow.ts` and `temporal-durability.ts` cover
recovery/probe only — campaigns has no workflow integration test yet),
cancellation and continue-as-new against a real server, end-to-end
poison-event dead-lettering, stuck-items queries against seeded
dead-letter/provider-action/outbox rows under two-tenant RLS, and the
remaining workflow families listed above. Every workflow still requires
replay, retry, timeout, duplicate-start, worker-restart, and relevant
human-decision tests before release.
