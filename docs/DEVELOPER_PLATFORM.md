# Developer Platform

Workstream 15 (queue item 15), first increment: scoped hashed API keys,
signed outbound webhooks over canonical outbox events, a curated
endpoint catalog with generated OpenAPI, and a `/developers` UI.
Pure logic lives in `@platform/developer`; persistence is migration
`0060_developer_platform.sql`; commands run in the API
(`developer.service.ts` / `developer.controller.ts`); delivery runs in
the worker (`developer-webhook-processor.ts`).

## Honesty rules

- **Secrets are shown once and never stored.** API keys are stored as a
  per-key salted SHA-256 hash. Webhook signing secrets are derived
  (below) and never persisted. The one-time secret is attached to the
  executed HTTP response only — it is never in the stored idempotency
  result, audit record, outbox event or logs, so an idempotent replay
  cannot re-show it and says so plainly.
- **Keys never bypass anything.** A key resolves to a scoped `SERVICE`
  tenant context and then flows through the same permission checks,
  OPA, approval park, idempotency and audit path as a human user.
- **The OpenAPI document is a curated subset**, not the whole tenant
  API. Coverage is stated wherever the catalog is served.

## API keys

Format: `prn_live_<10-char prefix>_<secret>`. The prefix is a
non-secret identifier (display + pre-tenant lookup via the narrow
`developer.resolve_api_key` SECURITY DEFINER function, mirroring the
webhook-ingress resolver); verification is a constant-time comparison
of the salted hash. Unknown prefix, wrong secret, revoked, expired and
tenant-mismatch all fail with the same 401.

- Create/revoke are **HIGH** canonical commands
  (`developer.api_keys.manage`): first submit parks for second-person
  approval (202 + `x-approval-id` replay); the key material is
  generated inside the executed command, so a parked request holds no
  secret.
- Scopes are permission codes validated against the
  `identity.permissions` catalog **and** the creator's own permissions —
  a key can never widen beyond its creator. Some permissions are never
  grantable to a key (`developer.*.manage`, `policy.approvals.decide`,
  `policy.rules.manage`, `integrations.secrets.rotate`,
  `billing.manage`, member/role management), so a leaked key cannot
  mint keys, approve its own HIGH commands or rotate provider secrets.
- Optional expiry (max 730 days), `last_used_at` (touched at most once
  a minute), revocation is a status, never a delete. The runtime role
  cannot `DELETE` key rows.
- Authentication: `Authorization: Bearer prn_live_…`. `x-tenant-id` is
  optional for keys and must match the key's tenant when present. The
  key acts as a `SERVICE` identity with subject `api-key:<prefix>` and
  null actor id (like the AI service identity, because approval
  requests reference human users); the stable subject binds approval
  requests to the key, so only that key can execute its HIGH commands
  after a second person approves.
- Rate limit: 600 requests/minute per key prefix + client IP, enforced
  in the API abuse-control hook before authentication work (429 +
  `Retry-After`). In-process fixed window, same limits as the other
  buckets — move to Valkey before running multiple API replicas.
- Audit/outbox: `developer.api_key.created` / `.revoked` with key id,
  name, prefix and scopes — never the secret or hash.

## Outbound webhooks

Subscriptions target an HTTPS URL and a set of allowlisted canonical
event types (curated from implemented producers in
`docs/EVENT_CATALOG.md`; anything else is rejected so a subscription
cannot silently never fire). Create and secret-rotate are **HIGH**
(`developer.webhooks.manage`, approval park, secret shown once);
disable/enable/test-send are MEDIUM.

### Signing

The per-subscription secret shown once is
`whsec_` + HMAC-SHA256(master, `developer-webhook:<tenant>:<subscription>:<salt>`),
where the master is resolved at create/delivery time through the
existing secret resolver from
`secret://env/developer/webhook-signing-master`
(env: `PLATFORM_SECRET_DEVELOPER_WEBHOOK_SIGNING_MASTER`). Only the
salt, the master reference and a 12-hex fingerprint are stored, so a
database leak alone yields no usable secret. Rotating replaces the
salt. **If the master is not configured, webhook creation fails closed
with a plain 503** — the operator must provision it in both API and
worker environments. Rotating the master invalidates every derived
secret; treat it as a platform-wide webhook secret rotation.

Deliveries carry:

- `x-platform-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`
  (verify with a 5-minute tolerance; `verifyWebhookSignature` in
  `@platform/developer` is the reference implementation),
- `x-platform-timestamp`, `x-platform-event`, `x-platform-delivery`.

### Delivery

The domain transaction commits its outbox event first. The worker then
materializes one delivery row per (active subscription, matching
event) — events from the last 7 days, after subscription creation,
idempotent against a unique index — claims due deliveries under a
lease, and only then makes the HTTPS call (provider-call-after-commit).
Results are recorded in a fresh tenant transaction: status, response
code, latency, bounded error summary. **Response bodies are never
stored.** Redirects are not followed; the call times out at 10s.

Retries: 2xx delivers; 408/429/5xx and network errors retry with
backoff 1m/5m/15m/1h/3h/6h/12h up to 8 attempts; other 4xx (including
3xx) are dead immediately. After 10 consecutive exhausted deliveries a
subscription is disabled automatically with a plain reason and a
`developer.webhook.disabled` outbox event; a person re-enables it from
the UI (which resets the failure count). Test-send queues a signed
`developer.webhook.test` delivery through the same path.

### SSRF guard

At create/update and again at delivery: HTTPS only, no credentials or
fragment, port 443/8443 only, hostname must be a public DNS name or a
public IP literal (loopback/private/link-local/CGNAT/metadata —
including `169.254.169.254` and `fd00:ec2::254` — documentation,
multicast and reserved ranges are refused, IPv4 and IPv6 including
IPv4-mapped forms). At delivery the hostname is resolved and **every**
answer must be public. Residual risk, stated plainly: the HTTP client
re-resolves when it connects, so a TTL-0 DNS-rebinding race between
the check and the connect is not fully closed until connection
pinning (resolve-then-connect-to-checked-IP with SNI/Host preserved)
lands. That is owed work, listed below.

## Catalog and OpenAPI

`GET /v1/developer/catalog` returns the permission catalog with a
per-permission `grantableToApiKey` flag for the caller, subscribable
event types, the curated endpoint list (EN+AR summaries), the rate
limit and the signature header. `GET /v1/developer/openapi.json`
serves an OpenAPI 3.1 document generated from that catalog.
**Coverage: Developer Platform endpoints only.** The wider tenant API
(CRM, commerce, messaging, …) is not yet catalogued and must not be
inferred from this list.

## UI

`/developers`: key list (prefix, scopes, state, last used, expiry),
create form with grantable-permission checkboxes, revoke; webhook list
with test/disable/enable/rotate-secret; delivery log (status, attempts,
receiver code, latency); endpoint catalog. Plain words, EN+AR labels,
waiting-state approval forms, secrets shown once in the form and never
persisted in browser storage.

## Schema

Migration 0060: `developer.api_keys`, `developer.webhook_subscriptions`,
`developer.webhook_deliveries` — all tenant-owned, `tenant_id` +
FORCE RLS, tenant-qualified FKs/indexes, runtime role cannot DELETE,
migrator probe asserts FORCE RLS + no runtime DELETE. Cross-tenant
access is limited to three SECURITY DEFINER functions:
`resolve_api_key` (pre-tenant key lookup), `materialize_webhook_deliveries`
and `claim_webhook_deliveries` (worker). The `developer.*` permissions
already existed in the 0002 catalog/templates; 0060 backfills
instantiated system roles.

## Remaining (not in this increment)

- OAuth apps / third-party authorization flows.
- SDKs and client libraries.
- Sandbox/test-mode tenants and test keys (`prn_test_…`).
- API versioning policy beyond the `/v1` prefix; cataloguing the wider
  tenant API in OpenAPI.
- IP allowlists per key; per-key rate-limit overrides; Valkey-backed
  counters for multi-replica API.
- Connection pinning to close the DNS-rebinding race; webhook payload
  size caps and per-tenant delivery concurrency limits.
- Key rotation as a first-class flow (today: create new + revoke old);
  delivery replay/redrive from the UI; DLQ surfacing beyond the
  delivery log's `dead` state.
- SQL-level RLS/lifecycle proof in CI (unit tests mirror the store
  contract; no live DB was available for this increment).
