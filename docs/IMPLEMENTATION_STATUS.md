# Implementation Status

**Last reconciled:** 2026-12-14

**Overall release state:** IN PROGRESS — engineering alpha, not a production release candidate.

**Reviewed `main`:** `31f82141abbb9b8a955b7b0e6ba0b45308b2d561` — merged Sales production closure.

**Main CI evidence:** the Sales merge commit records green Continuous Integration #651 for the Sales repository closure. Recovery previously passed Continuous Integration #551 (`38153985259`).

**Current product workstream:** release-acceptance preparation (queue item 23) on `codex/campaigns-production-closure-20261213`, local head `bfa91ac` (unpushed stack on merged Sales main, no exact-head CI yet). Every workstream 1–22 has a locally implemented, unit-verified increment on this branch; exact-head CI, live DB/RLS/browser proof, real providers and deploy are owed across the board. See `docs/RELEASE_ACCEPTANCE.md` for the per-item have/owed table and the 2026-12-14 local validation baseline (556/556 unit tests, typecheck/build pass, security scripts 6/7 with a diagnosed cached-image manifest gap).

**Requested Render preview:** not provisioned yet. The connected Render account exposes workspace `Preneura`, but isolated Postgres creation currently returns account-level `402 Payment information is required`. Repository implementation continues independently; this external hosting condition is not production or repository evidence.

## Evidence hierarchy

Repository state, exact-SHA CI and deployed runtime evidence override prose. A merged repository gate does not imply production acceptance. Development fixtures, static demos and development previews never count as production-provider proof.

## Verified repository gates

### Identity / Team / Organization — COMPLETE repository gate

Merged as `63bdb1bf5127684f2d15fb2a4dc05157af724617` after tenant/RLS, authorization, privileged-role, last-owner, browser and seven-job CI evidence.

### Self-service onboarding — COMPLETE repository gate

Merged as `9728098275ff42cf7397ea153a6b5a5026bf1a66`; main CI #505 passed. The reusable organization business profile, derived Team/Integration readiness, tenant-safe API/UI and protected browser journey are present. Configuration compilation/simulation, complete Arabic copy and production acquisition-to-activation remain later gates.

### Returns / Exchanges / Refunds — COMPLETE repository gate

Merged as `01b48010b749bc780bfbd21afb464e91553b26d5`; main CI #528 green. Repository scope includes policies/requests/lines/inspection/disposition/refunds/exchanges/timeline, approval-sensitive financial commands, provider-intent boundaries, API/UI, tenant/RLS lifecycle and browser evidence. Real payment/provider transports and complete durable orchestration remain later gates.

### Recovery — COMPLETE repository gate

Merged as `9c1dfd7d51d8e21f5ab5209c5a413b81105cdf4f`; main CI #551 (`38153985259`) green. Repository scope includes eligibility/suppression/consent, opportunities/offers/attempts/timeline, Messaging linkage, attribution/value semantics, protected expiry commands, registered Temporal expiry orchestration, retry/duplicate-start/signal/cancel/replay/restart evidence, API/UI, tenant/RLS lifecycle and protected browser acceptance.

Real provider delivery transports, production consent/provider policy evidence and final cross-product ROI/analytics remain later program gates.

### Sales — COMPLETE repository gate

Merged as `31f82141abbb9b8a955b7b0e6ba0b45308b2d561`; the merge commit records green CI #651. Repository scope includes CRM-referenced leads, qualification, configurable pipelines/stages, opportunities/activities, tenant-qualified schema/RLS/guards, protected API/UI, and two-tenant RLS, lifecycle and browser evidence.

## Branch increments 1–22 — IMPLEMENTED LOCALLY, evidence owed

Branch `codex/campaigns-production-closure-20261213` is based on merged Sales main and is not pushed. Migrations run 0001–0063. Each increment below is unit-verified locally only; none is CI-proven, live-DB-proven, browser-proven or deployed.

- **Campaigns (item 1):** migrations `0048`/`0049`; consent/suppression frozen at schedule and re-checked at dispatch (unknown consent is never permission; no dispatchable conversation = recorded skip, never a parallel send); scheduling/timezones/send windows, deterministic recipient identity, batching/rate limits, approval-gated launch/pause/resume/cancel, dispatch saga with no duplicate send on retry, receipt sync, metering, attribution; Temporal schedule coordination; `/campaigns` workspace; RLS/lifecycle/browser specs exist, exact-head CI owed.
- **CRM/Inbox/Tickets (item 2):** search/filter/pagination with totals, inbox name/preview/awaiting-reply, per-user read/unread (0050, actor-only mark-read/unread commands, unread filter/badge), ticket SLA summary. Remaining listed in the queue.
- **Temporal (item 3):** shared workflow policy, heartbeat/classified failures, continue-as-new guard, processor isolation, stuck-items surface. Replay/restart CI evidence and remaining workflow families owed.
- **Automation (4) / Configuration (5) / Simulation (6):** versioned allowlisted automations with durable runs (0051); blueprints/bundles with plain diff and approved apply/rollback via canonical commands (0052); side-effect-free simulation + automation test-run sharing evaluator semantics.
- **Connectors (7):** protected secret resolver, real WhatsApp Cloud adapter with per-connection webhook verification, commit-first provider ordering (0053). Real staging certification and the other channel/commerce/carrier/payment adapters remain external/owed; fixtures never count.
- **AI tools (8) / Gateway (9) / Knowledge (10) / Operators (11):** allowlisted typed-tool registry with tenant grants and approval-parked execution (0054); authenticated policy/budget gateway routing with provider fallback/breaker and redacted cost telemetry; access-scoped RAG with citations, injection scan and EN/AR eval harness (0055); ten operators with controlled modes, scope, caps, kill switch and evidence traces (0056).
- **Custom Data (12) / Analytics (13) / Billing (14) / Developer (15):** typed custom objects via canonical commands (0057); 28 grounded metrics with honest ROI states (0058); plans/entitlements/quotas/cost writing/invoices (0059, no payment provider); scoped API keys and signed SSRF-guarded outbound webhooks (0060).
- **Admin (16) / Governance (17):** tenant control center with canonical controls, audit viewer and honest health; customer export/erasure, consent, retention with floors and a classification gate (0061).
- **UX/i18n (18):** real Arabic i18n foundation (typed 269-key catalog, parity compile-enforced), shell/core surfaces bilingual, RTL/a11y pass; ~68 files / ~1,506 hardcoded strings remain in later increments.
- **Security (19) / Observability (20) / Performance (21) / Deployment-DR (22):** adversarial hardening with threat-model residuals; structured redacted logging, protected metrics, trace propagation, health/readiness, alerts (0062); SLOs with burn alerts, load harness, hot-path fixes, capacity model (0063); canonical backup-first deploy, backup/DR as code, restore drill, release checklist (repo-side only).

Promotion of any item still requires exact-head migrations/RLS, build/type/lint, lifecycle, protected browser, image/security, AI and secret-scan jobs green, merge and main verification — plus its item-specific remaining increments in `docs/CODEX_EXECUTION_QUEUE.md`.

## Strong foundations already on main

- PostgreSQL canonical tenant state and SQL-first migrations.
- Keycloak/JWT tenant authentication substrate and MFA assurance boundary.
- RBAC/OPA, digest-bound approvals, idempotency, immutable audit and transactional outbox.
- Connector/webhook/sync/provider-action ledgers with leases/retries/dead letters and deterministic development fixtures.
- CRM / Customer 360 strong foundation.
- Unified Messaging / Tickets / SLA strong foundation.
- Commerce / Orders complete repository gate.
- Shipping complete repository gate.
- Usage/metering, telemetry/error and shared direction-safe UI contracts.
- Early AI Gateway routing substrate only; not a production AI execution platform.

## Production boundaries still open

Everything in `docs/RELEASE_ACCEPTANCE.md` marked owed, in short:

- **Evidence:** exact-head CI (quality/integration/api-image/hosted-preview-image/ai-gateway/secret-scan + vps-package), integration DB/RLS/Temporal proof for migrations 0048–0063 (RLS scripts still missing for 0051/0054/0055/0056/0057/0059/0060/0061), browser e2e EN/AR, merge + main verification, VPS deploy smoke and restore drill — all on one exact SHA.
- **Real providers/secrets:** Meta staging certification, Instagram/Messenger/Email/Web Chat/Shopify/WooCommerce/carrier/payment adapters, OAuth/token lifecycle, external secret manager, payment provider for billing. Development fixtures never count.
- **Remaining increments per item:** see the dependency-order list in `docs/CODEX_EXECUTION_QUEUE.md` (e.g. inbox media/identity-resolution, Temporal workflow families, i18n increments 2–5, governance legal-hold/DPA, observability live proof, DB-backed load/soak).
- **External:** DNS/Traefik/Keycloak public access, offsite backup target/key custody/timers, registry publishing, PITR decision, Render preview billing.
- **Known small gap:** `docker/Dockerfile.api` cached-install COPY block misses 9 workspace manifests, failing one security script (6/7); exact fix recorded in `docs/RELEASE_ACCEPTANCE.md`.

## Promotion rule

A workstream is promoted only when schema/domain/service/API/worker/UI responsibilities, tenant/authorization/approval/idempotency/audit/outbox evidence, required durable orchestration and applicable browser/security gates pass on the exact revision being merged. PRENEURA must not be called production-ready until one immutable release candidate satisfies the complete acceptance specification.
