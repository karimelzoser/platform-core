# Codex Execution Queue

This is the authoritative dependency-ordered implementation queue for PRENEURA. A repository gate marked **COMPLETE** means its defined code/test evidence passed on an exact revision; it does **not** mean the full platform is production-ready.

## Execution discipline

- Keep one dependency-ready product workstream current.
- PostgreSQL remains canonical business state. Tenant relationships stay tenant-qualified and RLS-protected.
- Humans, APIs, workers, Temporal, Automation, Configuration and AI use the same typed command / RBAC / OPA / approval / idempotency / audit / outbox path.
- Provider calls happen after canonical commit. Development fixtures never count as production provider adapters.
- Long-running coordination belongs in Temporal, not polling loops or a second business database.
- A schema, endpoint, page, preview, old-SHA CI or workflow ID alone is never completion evidence.
- Production VPS/customer databases/provider accounts and the existing n8n installation are outside automated repository testing.

## Verified baseline

**Reviewed `main`:** `31f82141abbb9b8a955b7b0e6ba0b45308b2d561` — merged Sales production closure.

**Exact repository evidence:** the Sales merge commit records green Continuous Integration #651 for the Sales repository closure (including deterministic Sales selector and Shipping navigation acceptance fixes). Recovery previously passed Continuous Integration #551 (`38153985259`) on `9c1dfd7d51d8e21f5ab5209c5a413b81105cdf4f`. Sales is therefore promoted to COMPLETE repository gate. Sales is **not** in progress and Campaigns is **not** "not started" — older matrix rows saying so were stale and were reconciled 2026-12-14.

**Local branch head (2026-12-14):** `bfa91ac` on `codex/campaigns-production-closure-20261213`, an unpushed stack on merged Sales main. Every workstream 1–22 below has a locally implemented, unit-verified increment on this branch; **none** has exact-head CI, live DB/RLS/browser proof, real-provider proof or a deploy yet. Nothing on this branch may be claimed production- or CI-proven. The acceptance rule and per-item have/owed table live in `docs/RELEASE_ACCEPTANCE.md`.

A separate live preview is being moved to Render. Render currently blocks creation of the isolated Postgres resource with account-level `402 Payment information is required`; this is an external hosting/account gate and is not repository completion evidence.

## CURRENT — Release acceptance preparation (item 23, preparation only)

Items 1–22 each have a local increment (see dependency order below); the critical path is no longer new domain code but evidence: exact-head CI, integration DB/RLS/Temporal, browser e2e EN/AR, image/security scans, merge, deploy smoke and restore drill — all on one exact SHA (`docs/RELEASE_ACCEPTANCE.md`). Item 23 preparation (checklist, doc reconciliation, surface e2e spec, local validation baseline) is done locally; item 23 itself closes only when that evidence is green.

Campaigns (item 1) branch implementation, for the record:

- migrations `0048_campaigns.sql` (audiences/members, suppressions, campaigns, frozen runs/recipients, append-only recipient events/attributions/timeline, FORCE RLS, snapshot/terminal guards, usage meters, permission backfill) and `0049_messaging_provider_identity_nulls.sql` (pending outbound messages must not collide on a null provider id);
- consent/suppression eligibility frozen at schedule time and re-checked at dispatch — only explicit unsuppressed `OPTED_IN` customers with a dispatchable canonical Messaging conversation are eligible; excluded recipients remain as evidence;
- scheduling with timezone/send windows, deterministic recipient identity, batching and per-minute rate limits, pause/resume/cancel, receipts synced from canonical Messaging delivery state, cost/metering (`campaigns.recipient.queued`, `campaigns.run.launched`) and conversion attribution;
- protected API through canonical commands (RBAC/OPA/idempotency/audit/outbox), digest-bound approval requests for HIGH-risk launch/pause/resume/cancel, and per-recipient reserve → Messaging send → link dispatch that cannot duplicate a send on retry;
- Temporal schedule coordination (`platform-campaigns-v1`) that records due runs from committed events and never launches or sends by itself;
- responsive EN/AR-direction-safe `/campaigns` operator workspace;
- two-tenant RLS SQL, application lifecycle (freeze/approval/launch/pause/resume/dispatch/receipts/attribution), unit and protected browser-journey evidence (specs exist; exact-head CI run owed).

Remaining before Campaigns promotion: exact-head CI and merge/main verification; real provider adapters and template/broadcast initiation for recipients without an existing dispatchable conversation (currently recorded `SKIPPED/NO_DISPATCHABLE_CONVERSATION`, never fabricated); provider receipt webhooks beyond Messaging delivery-state sync (bounce/click), complete Temporal failure/replay evidence, and EN/AR copy closure.

## Completed repository gates

- Tenant / migration / RLS foundation — FOUNDATION COMPLETE.
- RBAC / OPA / approvals — FOUNDATION COMPLETE.
- Idempotency / immutable audit / transactional outbox — FOUNDATION COMPLETE.
- Connector / webhook / sync / provider-action infrastructure with deterministic development fixtures — FOUNDATION COMPLETE.
- CRM / Customer 360 — STRONG FOUNDATION; final closure remains later.
- Unified Messaging / Tickets / SLA — STRONG FOUNDATION; final closure remains later.
- Commerce / Orders — COMPLETE repository gate.
- Shipping — COMPLETE repository gate.
- Usage / metering / telemetry / shared UI contracts — FOUNDATION COMPLETE.
- Identity / Team / Organization — COMPLETE repository gate; merged `63bdb1bf5127684f2d15fb2a4dc05157af724617`.
- Self-service onboarding — COMPLETE repository gate; merged `9728098275ff42cf7397ea153a6b5a5026bf1a66`; main CI #505 green.
- Returns / Exchanges / Refunds — COMPLETE repository gate; merged `01b48010b749bc780bfbd21afb464e91553b26d5`; main CI #528 green.
- Recovery — COMPLETE repository gate; merged `9c1dfd7d51d8e21f5ab5209c5a413b81105cdf4f`; main CI #551 green.
- Sales — COMPLETE repository gate; merged `31f82141abbb9b8a955b7b0e6ba0b45308b2d561`; merge commit records green CI #651.

Repository completion does not waive later real-provider, complete Temporal, EN/AR UX, security, performance, governance or final release gates.

## Remaining dependency order

State key: **implemented locally** = code + unit tests verified locally on the branch; every item is additionally CI-owed and deploy-owed (see `docs/RELEASE_ACCEPTANCE.md` for the evidence each item still needs). Migrations now run 0001–0063.

1. **Campaigns — implemented locally** (0048/0049; exact-head CI, real-provider and broadcast-initiation gates remain).
2. **CRM / Customer 360 / Unified Inbox / Tickets / SLA final closure — increment implemented locally** (search/filter/pagination, inbox preview/awaiting-reply, per-user read/unread 0050, ticket SLA summary). Remaining: media/read receipts, identity-resolution, bulk maturity, saved views, templates, ticket categories/tasks/linking, SLA business-hours/escalation/notifications, Customer 360 timeline/merge/consent, live-DB/browser proof.
3. **Business durability / Temporal closure — increment implemented locally** (shared workflow policy, heartbeat/classified failures, continue-as-new guard, processor isolation, stuck-items). Remaining: workflow families for orders/shipping/returns/campaigns/automation, replay/restart CI evidence, reconciliation scan.
4. **Automation Studio — foundation implemented locally** (0051; versioned definitions, allowlisted canonical actions, durable idempotent runs, builder-lite UI). Remaining: live DB/NATS/approval/browser proof, richer triggers/branches/waits.
5. **Configuration compiler — foundation implemented locally** (0052; blueprints/bundles, plain diff, approved apply/rollback via canonical commands). Remaining: HIGH surfaces pending approval-delegation design, live proof.
6. **Configuration simulation — implemented locally** (side-effect-free simulation + automation test-run, shared evaluator). Remaining: browser proof, wider trace coverage.
7. **Production Connector Closure — increment implemented locally** (0053; protected secret resolver, real WhatsApp Cloud adapter, per-connection webhook verification). Remaining/external: Meta staging certification, Instagram/Messenger/Email/Web Chat/Shopify/WooCommerce/carrier/payment adapters, OAuth lifecycle, external secret manager.
8. **AI typed-tool platform — foundation implemented locally** (0054; versioned allowlisted registry, tenant grants, approval-parked execution). Remaining: larger catalog, live proof.
9. **AI Gateway production closure — increment implemented locally** (authenticated policy/budget routing, provider abstraction with fallback/breaker, tool proposals, redacted cost telemetry). Remaining: CI ruff/pytest, real provider, durable budgets + meter migration, API caller wiring.
10. **Knowledge/RAG + AI evaluation — foundation implemented locally** (0055; access-scoped ingestion/retrieval with citations, injection scan, EN/AR eval harness). Remaining: real embedder/reranker, file-upload extraction, live DB/pgvector/browser proof.
11. **AI Operators — foundation implemented locally** (0056; ten operators, controlled modes, tool/knowledge scope, caps, kill switch, evidence traces). Remaining: real provider, channel wiring, eval gating, live proof.
12. **Custom Data — foundation implemented locally** (0057; typed objects/fields/records via canonical commands, tenant RLS, UI). Remaining: import/export, automation triggers, AI exposure, views, live proof.
13. **Analytics / ROI — increment implemented locally** (0058; 28 grounded metrics, tenant-scoped query API, honest ROI, dashboard). Remaining: exports, attribution models, funnels, live proof.
14. **Billing / Metering commercial closure — increment implemented locally** (0059; plans/entitlements, quota enforcement, cost writing, invoices). Remaining/external: payment provider, dunning/tax/proration, messaging meter writer, automation quota gate, live proof.
15. **Developer Platform — foundation implemented locally** (0060; scoped API keys, signed outbound webhooks with SSRF guard, catalog/OpenAPI, UI). Remaining: OAuth/SDKs/sandbox, connection pinning, live proof; webhook signing master env at deploy.
16. **Admin Control Center — increment implemented locally** (tenant overview, canonical controls, audit viewer, honest health, UI). Remaining: live proof, invitation email; cross-tenant super-admin future.
17. **Data Governance — increment implemented locally** (0061; export/erasure, consent, retention with floors, classification gate, UI). Remaining: legal hold/DPA/residency/backup propagation, live proof.
18. **Full product UX closure — increment 1 implemented locally** (real i18n foundation, shell/core surfaces bilingual, RTL/a11y pass). Remaining: ~68 files / ~1,506 hardcoded strings (increments 2–5, `docs/UX_I18N.md`), browser/visual/RTL/mobile proof.
19. **Security hardening — increment implemented locally** (adversarial suite; escalation, approval precedence, JWT exp, sanitizers, SSRF, upload trust; threat model with 13 residuals). Remaining: dependency audit + image scans in CI, residual closure/acceptance, cached-image manifest fix (`docs/RELEASE_ACCEPTANCE.md`).
20. **Observability operations — increment implemented locally** (0062; structured redacted logging, protected metrics, trace propagation, health/readiness, alerts + runbook). Remaining: live scrape/alert/OTLP proof, Prometheus/Grafana deploy, log shipping/rotation.
21. **Performance / SLO / capacity — increment implemented locally** (0063; typed SLOs + burn alerts, load harness, hot-path fixes, capacity model). Remaining: DB-backed load/soak on disposable stack, live SQL proof.
22. **Production deployment / disaster recovery — repo-side increment implemented locally** (canonical backup-first deploy, backup/DR as code, restore drill, release checklist). Remaining/external: first real deploy, DNS/Traefik/Keycloak, offsite/key custody/timers, registry publishing, PITR decision.
23. **Immutable full release acceptance — preparation implemented locally** (`docs/RELEASE_ACCEPTANCE.md`, reconciled docs, surface e2e spec, validation baseline). Closes only when items 1–22 evidence is green on one exact SHA.

## External prerequisites

Repository engineering continues while production provider credentials/certification, launch geography/provider selection, carrier/payment commercial access, jurisdiction-specific review, Render billing for the requested isolated preview, and final production deployment authority are pending. These inputs stay explicit and are never fabricated with fixtures.

## Release evidence rule

PRENEURA remains **IN PROGRESS** until every mandatory workstream above is closed and the complete release gate passes on one immutable candidate. Update `IMPLEMENTATION_STATUS.md`, `PRODUCTION_READINESS_MATRIX.md`, `CAPABILITY_EVIDENCE_MATRIX.md` and `RELEASE_ACCEPTANCE.md` whenever a workstream is promoted.
