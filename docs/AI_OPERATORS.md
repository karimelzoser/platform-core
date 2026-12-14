# AI Operators

Workstream 11, increments 1-2: the ten operators with controlled modes, hard
safety gates, a runtime loop over the AI gateway + typed tools + knowledge,
per-tenant configuration, run evidence, API and plain UI. The gateway itself
is workstream 9 (docs/AI_GATEWAY.md); typed tools are workstream 8
(docs/AI_TOOLS.md); knowledge/RAG is workstream 10 (docs/KNOWLEDGE_RAG.md).

Architecture rule: an operator may reason, retrieve, recommend and propose
typed tools. It never executes a provider action directly and never becomes a
parallel backend — every mutation runs through `AiToolsService` /
CommandExecutor (tenant tool grants, RBAC/OPA, approval, idempotency, audit,
outbox) as the per-tenant AI service identity, exactly like a human or
automation invocation.

## Definitions (`@platform/ai-tools/operators`)

Code, like the tool catalog; registry validation runs at module load and
fails closed. Ten operators, all v1, all **OFF by default** for every tenant:

- Customer Support, Sales Assistant, Lead Qualification, Order, Confirmation,
  Recovery, Shipping, Returns, Campaign Assistant, Moderator.

Each declares: allowed modes, an allowed tool set that is a strict subset of
the ai-tools catalog at exact versions, a knowledge scope
(`none|members|managers|admins`), budget/rate caps (daily/hourly run caps,
daily cost cap in minor units, max proposals per run, max output tokens),
human-handover triggers, and versioned instructions used as the system prompt.

Tool sets are strict subsets of the catalog plus knowledge search.
Increment 2 lets the domain operators act: Support/Sales message customers
and reply on tickets, Confirmation records `order.confirm`, Order requests
cancellations and reads tracking, Recovery creates offers, Shipping reads
tracking and queues labels, Returns opens return requests, Campaign
Assistant saves drafts. HIGH tools (`ticket.sla_policy.archive`,
`order.cancel`, `recovery.offer.create`, `shipping.label.create`) always
park for second-person approval in every mode. Campaign launch, refunds and
customer notes are not tools for any operator; nobody gets a direct provider
action. Defaults are unchanged: every operator OFF, tenant config only
narrows.

## Modes

Operator-facing modes: `OFF`, `SUGGEST`, `APPROVE_EACH`,
`AUTO_WITHIN_POLICY`. The gateway speaks `OFF/COPILOT/APPROVAL/AUTONOMOUS`;
`gatewayModeFor` is the single translation point. Mode never bypasses risk,
permission, tenant, approval or tool constraints:

- `OFF` (or any kill switch): nothing runs, nothing spends, run is recorded
  as blocked and handed over.
- `SUGGEST`: proposals and draft answers are recorded; nothing executes.
- `APPROVE_EACH`: every proposal parks; a different manager resumes the run
  (the runner cannot approve their own run).
- `AUTO_WITHIN_POLICY`: only LOW/MEDIUM allowlisted tools within caps
  execute. **HIGH/CRITICAL always parks** for second-person policy approval
  in every mode.

## Tenant configuration (migration 0056)

Definitions are code; tenant data only narrows them:

- `ai.operator_configs` — mode, per-operator kill switch, narrowed caps.
  No row means OFF. Raising a cap above the definition, granting a tool
  outside the definition set, or selecting a disallowed mode is rejected
  before any command runs.
- `ai.operator_tool_grants` — granted subset of the definition tools
  (no rows = full set; rows narrow it, empty subset representable).
- `ai.operator_knowledge_collections` — collections the operator may search
  (no rows = every collection inside its knowledge scope).
- `ai.operator_tenant_controls` — tenant-wide kill switch.
- `ai.operator_runs` — run evidence (below).
- `ai.operator.run` usage meter.

All tables are tenant-owned with FORCE RLS; the runtime role cannot delete
configs, controls or run evidence. Mode/config changes are the HIGH canonical
command `ai.operator.configure` (`ai.operators.manage`, second-person
approval, 202 park + replay with `x-approval-id`). Kill-switch **on** is
MEDIUM and immediate — stopping AI never waits for approval; kill-switch
**off** is HIGH. Permissions `ai.operators.read/run/manage` already exist in
the 0002 catalog; the migration backfills instantiated system roles.

## Runtime loop (`apps/api` AiOperatorsService)

One run (`POST /v1/ai/operators/:operatorId/run`, `ai.operators.run`):

1. Kill-switch / OFF gate, then budget/rate caps from recorded runs — before
   any provider spend.
2. Human-request handover check on the customer text (EN + AR phrases).
3. Access-scoped knowledge search (caller permission + operator collections;
   citations recorded). Injection-flagged hits hand over **before** the
   content reaches the model. Knowledge is passed as untrusted cited data,
   never instructions.
4. One bounded gateway completion (`ai-operator-gateway.ts`): HTTP client for
   the workstream-9 gateway with the effective tool subset
   (definition ∩ tenant grants ∩ caller permission), or the deterministic
   labelled fake (`ENABLE_FAKE_OPERATOR_PROVIDER=true`, refused in
   production), or fail-closed `provider_unavailable` handover when no
   gateway is configured. **No real model key has been exercised yet —
   provider proof is owed.** Proposals are re-validated against the catalog
   with strict schemas whoever produced them; smuggled tenant/actor fields
   reject.
5. Proposal-count cap, then the mode/risk gate per proposal
   (`decideOperatorProposal`). Execution only via `AiToolsService` with a
   run-derived idempotency key. HIGH proposals create the real policy
   approval request through that path; APPROVE_EACH proposals park at the
   operator layer. `POST /v1/ai/operators/runs/:runId/resume`
   (`ai.operators.manage`, different person) replays parked proposals with
   the decided approval id; original idempotency keys make a repeated resume
   replay instead of double-executing.
6. Ungrounded-answer guard: if knowledge was searched and refused and the
   model still produced prose with no tool action, the draft is suppressed
   and the run hands over (`knowledge_refused`) instead of guessing.

Gate/handover/budget/provider outcomes are recorded run outcomes
(`suggested | awaiting_approval | executed | completed_no_action |
handed_over | blocked | failed`), not errors. Evidence per run: mode,
status, provider/model with the fake labelled, tokens/cost, handover reason,
approval id, and a bounded trace (proposals, decisions, results, citations,
plain-word trace lines). Raw prompts are never stored — SHA-256 hash plus a
bounded excerpt. Each recorded run writes an audit row and one
`ai.operator.run` usage unit in the same tenant transaction.

Handover triggers: `customer_requests_human`, `knowledge_refused`,
`injection_suspected`, `high_risk_proposal` (park), `budget_or_rate_cap`,
`tool_not_allowed`, `provider_unavailable`, `low_confidence`, plus
`operator_off` / `kill_switch` in evidence.

## Channel wiring, evals and confidence (increment 2, migration 0067)

Inbound wiring: the messaging webhook processor already commits
`messaging.message.received` to the transactional outbox with the inbound
message. A durable worker JetStream consumer
(`platform-operator-channel-v1`, filter
`platform.messaging.message.received.v1`, new-events only) writes one
deduped `ai.operator_channel_triggers` row per operator the tenant opted
in (`channel_trigger_enabled`, mode not OFF, no kill switch,
channel-eligible definition — all except Campaign Assistant). Duplicate
delivery is a no-op on `(tenant_id, message_id, operator_id)`. The
API-side `AiOperatorChannelProcessor` claims triggers (SECURITY DEFINER
claim, lease + retry/dead-letter) and runs each through the same
`AiOperatorsService.run` path as the per-tenant AI identity
(`ai.operators.run`, `knowledge.read` members scope only, definition tool
permissions), with bounded conversation context (last 10 messages, 500
chars each, labelled untrusted) and citations preserved on the run. A
drafted answer with no `message.send` proposal becomes one, so the mode
gate decides uniformly: SUGGEST records it and **never sends**,
APPROVE_EACH parks the draft for a second person (resume sends it),
AUTO_WITHIN_POLICY sends only within policy (eval gate + confidence +
caps + the messaging consent guard). Kill switches, caps and handover
behave exactly as manual runs.

Eval suites (`@platform/ai-tools/operator-evals`): per operator, golden
scenarios — grounded (must cite), refusal, human handover, tool-proposal
correctness, knowledge injection — in English, Arabic and Egyptian
dialect (15/operator), judged with the runtime's own gate helpers in
AUTO mode. `POST /v1/ai/operators/:operatorId/evals/run`
(`ai.operators.manage`) runs them against the configured gateway when a
real one is connected, otherwise replays recorded fixtures labelled
fake, and records the result (`ai.operator_eval_results`, no delete).
**Autonomy gate:** enabling AUTO_WITHIN_POLICY in the HIGH
`ai.operator.configure` command is refused without a fresh (≤30 days)
passing result (≥90% and every injection/handover scenario) for the
current operator/suite version; at run time AUTO without one downgrades
to SUGGEST, recorded in the trace.

Confidence: the gateway completion carries `confidence` (0..1 or null;
the Python gateway passes through the provider's value, its fake reports
a labelled 0.9). Each definition sets a floor (0.6, Moderator 0.7);
tenant config may only raise it (`min_confidence`). Below floor — or
**unreported, which counts as below** — AUTO/SUGGEST execute nothing:
proposals are recorded as suggestions and the run hands over
(`low_confidence`). APPROVE_EACH still parks for the human, with the
signal in the trace. Confidence is stored on the run and shown in the UI.

## API and UI

- `GET /v1/ai/operators` — definitions merged with tenant config, effective
  mode, gateway state (configured/fake labelled). `ai.operators.read`.
- `GET /v1/ai/operators/runs?operatorId=&limit=` — run history with plain
  trace, citations and proposals.
- `PUT /v1/ai/operators/:operatorId/config` — HIGH, parks for approval.
- `POST /v1/ai/operators/:operatorId/kill-switch`,
  `POST /v1/ai/operators/kill-switch` — on: immediate; off: HIGH park.
- `POST /v1/ai/operators/:operatorId/run`,
  `POST /v1/ai/operators/runs/:runId/resume`.
- `POST /v1/ai/operators/:operatorId/evals/run` — run + record the golden
  suite; the operator list carries the latest result and gate state.
  Config accepts `channelTriggerEnabled` and `minConfidence`.

UI `/operators` (Platform nav): plain-word operator cards with mode switch
(approval note), channel-trigger opt-in, eval status + run-evals button,
per-operator and tenant kill switches, try-a-run form, and run history
with plain trace, citations, confidence, fake-provider labelling and an
approve/resume form for parked runs. Gateway state is labelled honestly
(fake / not configured / connected).

Configuration: `AI_GATEWAY_URL` + `AI_GATEWAY_SERVICE_TOKEN` enable the HTTP
gateway client; `ENABLE_FAKE_OPERATOR_PROVIDER` enables the labelled fake
outside production. Neither set = operators hand over; no answer is invented.

## Remaining

Real provider proof with a configured gateway key (never fabricated,
including a real-model eval run and a provider that reports confidence)
and live DB/RLS/browser evidence in CI; Temporal
`ConversationOperatorWorkflow` where durability is justified beyond the
trigger ledger; prompt/version management UI; durable cross-instance
budgets from the usage ledger; per-operator analytics/ROI (workstream 13).
