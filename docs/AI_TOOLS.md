# AI Typed Tools

Workstream 8, increments 1-2: the versioned allowlisted tool registry and
its execution endpoint. AI never executes provider actions directly; a tool
proposal runs only through the canonical domain-command path.

## Registry (`@platform/ai-tools`)

Pure package: catalog, strict zod input/output schemas, registry validation
(run at module load), permission/grant-filtered catalog, output redaction and
dry-run simulation. Each tool declares id + immutable version, exactly one
canonical command, permission, risk, resource, approval policy, idempotency,
audit action, usage meter, data sensitivity, timeout and redacted output
fields. Unknown tool ids/versions and unknown input fields (including
smuggled tenant/actor/permission/instruction fields) are rejected — tool
input is data, never instructions.

Catalog (all v1, 16 tools): `customer.lookup` (read, contact value
redacted), `ticket.assign`, `ticket.resolve`, `conversation.assign`,
`lead.qualify`, `ticket.sla_policy.archive` (HIGH), plus increment 2 domain
command tools so operators can act: `message.send` (MEDIUM,
`messaging.conversation.reply`; the domain command now rejects opted-out /
suppressed customers for every actor), `ticket.reply` (LOW, INTERNAL by
default), `order.confirm` (MEDIUM), `order.cancellation.request` (MEDIUM),
`order.cancel` (HIGH cancellation review — parks), `recovery.offer.create`
(HIGH, policy caps enforced by domain), `shipping.tracking.get` (read,
address never projected), `shipping.label.create` (HIGH provider-action
queue — parks, never a direct carrier call), `returns.create` (MEDIUM,
policy window enforced by domain) and `campaign.create_draft` (MEDIUM,
draft only). Each command mirrors the existing domain command's
action/permission/risk exactly. Excluded deliberately: campaign
schedule/launch (human HIGH), refunds, and `customer.note.add` (no canonical
command exists). No migration was needed: `ai.tool_grants` (0054) is generic
over tool id/version and every permission already exists, so new tools are
ungranted (fail-closed) until a tenant admin grants them through the HIGH
grant command.

## Execution (`apps/api` `AiToolsService` / `AiToolsController`)

- `GET /v1/ai/tools` — catalog filtered by caller permission and tenant grant
  (`ai.tools.read`; `ai.tools.manage` holders also see ungranted tools).
- `GET /v1/ai/tools/:toolId?version=` — describe one tool.
- `GET /v1/ai/tools/grants`, `PUT /v1/ai/tools/:toolId/grant` — grant state;
  changing a grant is the HIGH canonical command `ai.tool_grant.set`
  (`ai.tools.manage`), so it parks for second-person approval.
- `POST /v1/ai/tools/:toolId/execute` — `{ version?, input, dryRun? }` with
  `Idempotency-Key` (command tools) and optional `x-approval-id`.

Three gates, all fail-closed: caller holds `ai.operators.run` plus the tool's
canonical permission; the tenant has an enabled grant for the exact tool
version (`ai.tool_grants`, migration 0054 — no grant, no execution); then
CommandExecutor RBAC/OPA/approval/idempotency/audit/outbox. Execution runs as
the per-tenant AI service identity (subject `ai:<tenantId>`, actorType `AI`)
holding exactly the granted tool's permission, dispatching to the existing
domain service method for the canonical command. HIGH/CRITICAL tools answer
202 with the persisted approval id and execute only when the same call is
replayed with `x-approval-id` after a second person decides.

Read tools run the canonical tenant-scoped read under RLS and write an audit
row. Dry-run reuses the simulation semantics (same validation/gates, zero
domain writes, deterministic trace digest). Every completed, parked or
dry-run call records one `ai.tool.call` usage unit under a deterministic
idempotency key (replays never double-count) and returns a structured
`traceId`. Results are schema-checked and redacted per the tool contract.

## Remaining

Refund/launch tools (human-only for now), a customer-note command if the
domain grows one, and live DB/RLS/browser evidence. Gateway proposal wiring, operator modes/allowed-tool sets and
per-operator budgets/rate limits landed in workstream 11
(docs/AI_OPERATORS.md).
