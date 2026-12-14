# AI Gateway

Workstream 9, first increment: authenticated routing, provider abstraction,
policy/budgets, tool-proposal protocol, telemetry/cost. The gateway
centralizes model/provider interaction; it never executes tools or provider
actions. Business mutations stay in the API `AiToolsService` /
CommandExecutor path (grants, RBAC/OPA, approval, idempotency, audit,
outbox) — see `docs/AI_TOOLS.md`.

## Endpoints (service-token authenticated except `/health`)

- `GET /health` — container healthcheck, no config leaked.
- `POST /v1/routes` — tier decision; HIGH/CRITICAL risk routes to human
  escalation (tier 4), `OFF` operators are rejected, response includes the
  allowlisted `model_candidates`.
- `GET /v1/models` — allowlisted models (id, provider, capabilities, caps,
  currency). Base URLs and key references are never exposed.
- `POST /v1/completions` — one bounded model call. Body carries tenant +
  actor context (`tenant_id`, `actor_id`, `actor_type`, optional
  `operator`/`mode`/`risk`/`language`), `capability` (`chat` |
  `tool_proposals`), optional `model_id` + `fallback_model_ids`,
  `messages`, `max_tokens`, `temperature`, `allowed_tools`
  (`[{tool_id, version}]`), `idempotency_key`, `correlation_id`. Unknown
  fields are rejected.

## Policy (server-side, fail-closed)

- Tenant allowlist (`AI_GATEWAY_TENANT_ALLOWLIST`, comma-separated UUIDs).
  Empty in production denies every tenant; empty in development/test allows
  local preview only.
- Model allowlist: only models in `AI_GATEWAY_MODELS_JSON` are callable;
  no models configured answers `provider_not_configured`.
- Capability allowlist (`AI_GATEWAY_ALLOWED_CAPABILITIES`, default
  `chat,tool_proposals`) intersected with each model's capabilities.
- Bounds: global `AI_GATEWAY_MAX_TOKENS_CEILING` (default 4096),
  `AI_GATEWAY_TEMPERATURE_CEILING` (default 1.0), `AI_GATEWAY_MAX_INPUT_CHARS`
  (default 64000), plus stricter per-model caps.
- `mode=OFF` and HIGH/CRITICAL risk never spend provider budget
  (`operator_is_off` / `high_risk_requires_approval`).

## Budgets

Per-tenant daily + monthly caps in one currency:
`AI_GATEWAY_TENANT_BUDGETS_JSON` (`{"<tenant uuid>": {"daily_cap": "5",
"monthly_cap": "50", "currency": "USD"}}`), falling back to
`AI_GATEWAY_DEFAULT_DAILY_BUDGET` / `AI_GATEWAY_DEFAULT_MONTHLY_BUDGET` /
`AI_GATEWAY_BUDGET_CURRENCY`. Defaults are **zero**: a paid model cannot
spend until a cap is configured (`budget_not_configured`); an estimate that
would exceed the remaining cap is `budget_exceeded` before any provider
call. A call reserves its worst-case estimate (highest-priced candidate,
full `max_tokens`) and settles to actual estimated cost, so concurrent
calls in this process cannot jointly overshoot. Budget state is in-process
(single instance); durable cross-instance budgets belong in the API/DB
metering path consuming the usage records below.

## Providers

`AI_GATEWAY_MODELS_JSON` is a list of model entries: `id`, `provider`
(`openai_compatible` | `fake`), `provider_model`, `capabilities`,
`base_url`, `api_key_env` or `api_key_secret_ref` (`env:NAME`),
`input_price_per_1k_tokens`, `output_price_per_1k_tokens`, `currency`,
`max_tokens_cap`, `temperature_cap`, `timeout_seconds`, `max_retries`.
Secrets are env/secret-reference only — inline key fields are rejected at
boot, keys are read at call time, sent only to the configured base URL
(https, or http loopback for local models; redirects are never followed
with the Authorization header), and never logged. In production a
configured model whose key env var is unset refuses boot.

The OpenAI-compatible adapter posts to `{base_url}/chat/completions` with a
bounded timeout and response-size cap; provider error bodies are never
echoed. Retry is bounded (`max_retries` ≤ 3, exponential backoff) and only
for retryable failures (timeout, network, 429, 5xx); auth/request errors
fail fast without fallback so misconfiguration is not masked. After retries
the next candidate model is tried (fallback chain = config order, or
`model_id` + `fallback_model_ids`). A per-model circuit breaker opens after
`AI_GATEWAY_CIRCUIT_BREAKER_THRESHOLD` consecutive failed calls (default 5)
for `AI_GATEWAY_CIRCUIT_BREAKER_COOLDOWN_SECONDS` (default 30), then allows
one half-open trial.

The `fake` provider is deterministic and labelled (`[fake-provider]`
echo; a `tool: {json}` user message emits that tool call for proposal
tests). It requires `AI_GATEWAY_ENABLE_FAKE_PROVIDER=true` and is refused
in production. **No real provider key has been exercised yet — provider
proof is owed** (see Remaining).

## Tool proposals

With `capability=tool_proposals` the caller (API, which knows tenant
grants) lists `allowed_tools`; the gateway describes only that subset to
the model and validates every returned tool call against the catalog
mirror of `@platform/ai-tools` v1 (`customer.lookup`, `ticket.assign`,
`ticket.resolve`, `conversation.assign`, `lead.qualify`,
`ticket.sla_policy.archive`) with strict input schemas — unknown fields,
including smuggled tenant/actor/permission/instruction fields, reject the
whole response. Each proposal returns `tool_id`, `version`, validated
`input`, `command_action`, `permission`, `risk`, `requires_approval`,
`idempotency`, `resource`, and `execution: "proposal_only"`. The API then
executes through `AiToolsService` after grant/RBAC/OPA/approval checks;
HIGH tools park for second-person approval there.

## Telemetry, cost, metering

One structured JSON log record per call (`ai_gateway.call`): request id,
tenant, actor type, operator, capability, model, provider, outcome,
error code, input/output tokens, usage source (`reported` | `estimated`),
estimated cost from configured prices, currency, latency, attempt count,
tool-proposal count, correlation id. Prompt/response content and secrets
are never recorded. Successful responses also return metering-shaped
`usage_records` (`ai.model.request`, `ai.model.input_tokens`,
`ai.model.output_tokens`; meter version 1, deterministic idempotency keys
derived from the caller's key) for the API to persist in the usage ledger.
Those three meters still need registering in a migration before the API
persists them; `ai.tool.call` already exists (migration 0054) and is
recorded by the API at execution time.

## Remaining

Real provider proof with a configured key (never fabricated), persist model
usage records + durable budgets + register the three model meters (the API
operator runtime caller landed in workstream 11, docs/AI_OPERATORS.md),
embeddings/reranker provider proof + gateway-side RAG orchestration
(knowledge ingestion/retrieval/citations landed in workstream 10,
docs/KNOWLEDGE_RAG.md), streaming, per-tenant rate limits, and CI pytest
evidence for the FastAPI layer.
