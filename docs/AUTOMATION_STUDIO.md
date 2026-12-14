# Automation Studio

Workstream 4 (safe declarative automation). First increment: the foundation —
versioned definitions, durable runs, allowlisted canonical actions. No
arbitrary JavaScript/Python/SQL/raw-HTTP step exists or can be expressed.

## Definition model

A definition is `{ trigger: { eventType }, steps: [...] }`, owned by
`@platform/automation`:

- **Trigger** — one canonical domain event type from the implemented outbox
  catalog (`tickets.record.created`, `tickets.record.assigned`,
  `sales.lead.created`, `sales.lead.qualification_updated`,
  `messaging.conversation.assigned`, `campaigns.campaign.scheduled`).
  Each trigger declares typed fields: `event.*` from the emitted payload and
  `resource.*` from a snapshot of the referenced resource frozen into the run
  context at run creation.
- **Condition step** — typed `field / operator / value` leaves combined with
  `all`/`any`, with `then`/`else` branches (max 20 steps total, depth 3).
- **Wait step** — a duration in minutes (1–43,200).
- **Action step** — one allowlisted canonical command plus typed input
  bindings (`literal` or `field`). The allowlist mirrors each domain
  command's action, permission and risk exactly:
  `tickets.record.assign` (LOW), `tickets.record.resolve` (MEDIUM),
  `messaging.conversation.assign` (LOW), `messaging.conversation.close`
  (MEDIUM), `sales.lead.qualify` (MEDIUM), `tickets.sla_policy.archive`
  (HIGH — the approval-path proof).

Validation rejects unknown triggers, actions, fields, inputs, wrong types and
unknown enum values with plain errors. Drafts may be saved invalid (errors
returned); publishing is the gate.

## Publishing and identity

- Draft CRUD, validate, publish, enable/disable and run listing live under
  `/v1/automations`, guarded by the existing `automation.*` permissions
  (catalogued in migration 0002, backfilled to system roles in 0051).
- Publish is HIGH risk and goes through the digest-bound approval flow; the
  digest binds the exact definition hash, and the publish transaction
  re-checks the hash so approving one draft can never publish a changed one.
- The publisher must personally hold every action permission in the
  definition, because at runtime the automation executes as a per-tenant
  service identity (`subject = automation:<automation_id>`, actorType
  `SERVICE`) holding exactly the permissions the published version needs.
- Published versions are immutable (trigger-enforced); a run always executes
  the version it started with.

## Runtime

- Intake is a durable JetStream consumer (`platform-automation-v1`) on the
  committed-event stream. Only catalog trigger types match; each enabled
  automation gets one durable run per event, idempotent via the
  `(tenant_id, automation_id, version_id, trigger_event_id)` unique
  constraint + `ON CONFLICT DO NOTHING` — duplicate delivery is one run.
- Runs advance through the `@platform/automation` engine; every condition
  verdict, wait, approval park and action outcome is append-only step
  evidence (`automation.run_steps`).
- **Waits/approvals use a leased due-step processor, not Temporal, in this
  increment.** Rationale: the processor/supervisor pattern and the
  `SECURITY DEFINER` claim-function pattern (`automation.claim_due_runs`,
  mirroring `tickets.claim_due_sla_tickets`) already exist; run state is a
  small serializable program counter; and a Temporal `AutomationWorkflow`
  can replace the scheduler later without changing definitions, evidence or
  the action path. This is a scheduler choice, not a semantics shortcut:
  leases + per-step idempotency keys make crash/replay safe.
- Every action executes through `CommandExecutor` with the canonical
  definition mapped in `apps/worker/src/automation-actions.ts`, so
  RBAC/OPA, approval, idempotency (`automation:<run_id>:<step_key>`), audit
  and outbox behave exactly as for a human invocation. HIGH-risk actions
  park the run in `WAITING_APPROVAL` with the persisted approval id; the run
  resumes only after a second person approves, and a rejected/expired
  approval fails the run without executing.
- Run creation records one `automation.run` usage unit; terminal runs emit
  `automation.run.completed` / `automation.run.failed` outbox events.
- The `/automations` workspace is builder-lite (trigger select, two
  condition rows, optional wait, action select) in plain words, with the
  automation list, publish/enable controls and recent runs with plain
  status. No visual canvas in this increment.

## Remaining in workstream 4

- Live PostgreSQL/RLS, NATS and approval-flow proof in CI (two-tenant
  isolation, duplicate-delivery single-run, approval park/resume, lease
  recovery) and protected browser journey for `/automations`.
- Temporal `AutomationWorkflow` scheduler (or a recorded decision to keep
  the due-step processor) with replay/restart evidence.
- Wider trigger/action catalogs (commerce, shipping, recovery, campaigns
  operations) added only with their canonical command mappings.
- Run cancellation API/UI (`automation.runs.cancel` exists in the catalog)
  and per-automation run history filtering/pagination.
- EN/AR copy closure for the workspace; definition diff/history UI.

## Test-run implemented increment (2026-12-14, slice 12, workstream 6)

Side-effect-free manual test-run sharing the runtime evaluator:

- `POST /v1/automations/test-run` (`automation.workflows.read`, no
  idempotency key) takes exactly one definition source — a raw candidate
  `definition`, an `automationId` with `source: draft|published`, or a
  specific `versionId` — plus synthetic trigger `values` keyed by catalog
  field name (`event.*`/`resource.*`) and an optional virtual start `now`
  (fixed default, so traces are deterministic).
- `simulateAutomationRun` in `@platform/automation` validates the
  definition and the typed test values against the same catalogs, then
  drives the exact worker engine (`advanceAutomationRun`) with mock ports:
  actions are recorded as would-execute (with the same catalog
  type/required/enum/bounds and record-id input checks the mapped commands
  apply) instead of executing, waits advance a virtual clock, and a
  HIGH/CRITICAL action parks at the same approval point as runtime — the
  trace shows the pause, then continues under the stated assumption that a
  second person approves. The plain-words trace covers trigger, each
  condition verdict with test values, waits, approval parks, would-run
  actions with resolved inputs, and failure points.
- **Nothing is persisted** (chosen over simulation-evidence rows): no run
  row, step evidence, audit, outbox event, usage unit or approval is
  created, no message is sent and no command executes. The response trace
  (with a deterministic `traceDigest`) is the only artifact; keeping it is
  the caller's choice. Tests assert trace/action parity against driving
  `advanceAutomationRun` directly, determinism, and zero command execution
  at the service layer.
- UI: "Test — nothing runs for real" per automation on `/automations`,
  with typed synthetic-value fields built from the trigger catalog (enum
  selects, number inputs, example record ids prefilled), draft/published
  choice when both share a trigger, and a separate published test form
  when the published trigger differs from the draft's.

Remaining: simulation evidence persistence if ever wanted, blueprint
scenarios, EN/AR copy closure, exact-head CI (RLS/browser) evidence.
