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

**Exact repository evidence:** the Sales merge commit records green Continuous Integration #651 for the Sales repository closure (including deterministic Sales selector and Shipping navigation acceptance fixes). Recovery previously passed Continuous Integration #551 (`38153985259`) on `9c1dfd7d51d8e21f5ab5209c5a413b81105cdf4f`. Sales is therefore promoted to COMPLETE repository gate.

A separate live preview is being moved to Render. Render currently blocks creation of the isolated Postgres resource with account-level `402 Payment information is required`; this is an external hosting/account gate and is not repository completion evidence.

## CURRENT — Campaigns

Branch: `codex/campaigns-production-closure-20261213`, based on merged Sales main `31f82141abbb9b8a955b7b0e6ba0b45308b2d561`. Not pushed; no exact-head CI evidence yet, so Campaigns is not COMPLETE.

Implemented on the branch:

- migrations `0048_campaigns.sql` (audiences/members, suppressions, campaigns, frozen runs/recipients, append-only recipient events/attributions/timeline, FORCE RLS, snapshot/terminal guards, usage meters, permission backfill) and `0049_messaging_provider_identity_nulls.sql` (pending outbound messages must not collide on a null provider id);
- consent/suppression eligibility frozen at schedule time and re-checked at dispatch — only explicit unsuppressed `OPTED_IN` customers with a dispatchable canonical Messaging conversation are eligible; excluded recipients remain as evidence;
- scheduling with timezone/send windows, deterministic recipient identity, batching and per-minute rate limits, pause/resume/cancel, receipts synced from canonical Messaging delivery state, cost/metering (`campaigns.recipient.queued`, `campaigns.run.launched`) and conversion attribution;
- protected API through canonical commands (RBAC/OPA/idempotency/audit/outbox), digest-bound approval requests for HIGH-risk launch/pause/resume/cancel, and per-recipient reserve → Messaging send → link dispatch that cannot duplicate a send on retry;
- Temporal schedule coordination (`platform-campaigns-v1`) that records due runs from committed events and never launches or sends by itself;
- responsive EN/AR-direction-safe `/campaigns` operator workspace;
- two-tenant RLS SQL, application lifecycle (freeze/approval/launch/pause/resume/dispatch/receipts/attribution), unit and protected browser-journey evidence.

Remaining before promotion:

- exact-head seven-job CI and merge/main verification;
- real provider adapters and template/broadcast initiation for recipients without an existing dispatchable conversation (currently recorded `SKIPPED/NO_DISPATCHABLE_CONVERSATION`, never fabricated);
- provider receipt webhooks beyond Messaging delivery-state sync (bounce/click), complete Temporal failure/replay evidence, and EN/AR copy closure.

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

1. **Campaigns — CURRENT** (branch implementation above; exact-head CI, real-provider and broadcast-initiation gates remain).
2. **CRM / Customer 360 / Unified Inbox / Tickets / SLA final closure** — remaining maintenance, identity-resolution, search/filter/bulk, inbox/media/read, templates, ticket task/category/link, business-hours/escalation/notification and dedicated browser gaps.
3. **Business durability / Temporal closure** — integration reconciliation, orders, shipping/rescue, returns/refunds, recovery, campaigns, support/operator and later automation workflow/activity families; retries/timeouts/heartbeats/cancellation/signals/updates/duplicate starts/replay/evolution/restarts.
4. **Automation Studio** — safe declarative versioned triggers/conditions/branches/waits/actions and durable runs; no arbitrary JS/Python/SQL/raw HTTP.
5. **Configuration compiler** — versioned blueprints/bundles, normalize/compile/validate/diff/approve/apply/publish/history/rollback.
6. **Configuration simulation** — side-effect-free synthetic traces sharing runtime policy semantics.
7. **Production Connector Closure** — protected secrets plus real Meta/WhatsApp/Instagram/Messenger/Email/Web Chat/API, Shopify, WooCommerce and selected launch carrier/payment transports.
8. **AI typed-tool platform** — versioned allowlisted tools mapped only to canonical commands with actor/tenant/resource/permission/risk/approval/idempotency/audit/usage contracts.
9. **AI Gateway production closure** — authenticated routing, providers/models/capability policy/budgets/fallback/telemetry/cost.
10. **Knowledge/RAG + AI evaluation** — access-scoped ingestion/retrieval/citations/freshness/deletion plus repeatable EN/AR/dialect security/quality/latency/cost tests.
11. **AI Operators** — Support, Sales, Lead Qualification, Order, Confirmation, Recovery, Shipping, Returns, Campaign Assistant and Moderator with controlled modes and hard safety gates.
12. **Custom Data** — typed tenant tables/fields/records/permissions/import/export/UI/events/automation/AI tools; no arbitrary SQL.
13. **Analytics / ROI** — idempotent projections/rebuilds and attribution/cost dashboards with measured performance.
14. **Billing / Metering commercial closure** — plans/subscriptions/entitlements/quotas/trials/periods/overages/provider-cost allocation/invoice references/suspension.
15. **Developer Platform** — scoped hashed API keys and signed outbound canonical-event webhooks with rate limits/retries/DLQ/logs/docs/UI/audit.
16. **Admin Control Center** — privileged operational visibility and audited remediation.
17. **Data Governance** — retention/export/deletion/anonymization/consent/media/raw-webhook/AI-trace cleanup/secret lifecycle/suspension/deletion propagation.
18. **Full product UX closure** — one design system, complete EN LTR + AR RTL translations/formatting/bidi, desktop/tablet/mobile, keyboard/focus/reduced-motion, practical WCAG 2.2 AA and complete application states.
19. **Security hardening** — BOLA/IDOR/tenant escape, privilege escalation, approval replay/substitution/concurrency, webhook forgery/replay, SSRF/injection/upload/API-key abuse, prompt/tool/RAG/admin misuse, dependency/image/SBOM closure.
20. **Observability operations** — production logs/metrics/traces/dashboards/alerts/runbooks.
21. **Performance / SLO / capacity** — normal/peak/burst/provider-slowdown/restart/saturation/backpressure/soak evidence.
22. **Production deployment / disaster recovery** — explicit dev/staging/prod topology, immutable images, migration job, private infrastructure, durable media/secrets, backup/restore/PITR, upgrade/rollback drills and deploy provenance.
23. **Immutable full release acceptance** — one release candidate passes clean install, migration chain, tenant/adversarial tests, actual workflows, authorized real staging providers, EN/AR/responsive/a11y, load/failure, backup/restore/upgrade/rollback, UAT and launch verification.

## External prerequisites

Repository engineering continues while production provider credentials/certification, launch geography/provider selection, carrier/payment commercial access, jurisdiction-specific review, Render billing for the requested isolated preview, and final production deployment authority are pending. These inputs stay explicit and are never fabricated with fixtures.

## Release evidence rule

PRENEURA remains **IN PROGRESS** until every mandatory workstream above is closed and the complete release gate passes on one immutable candidate. Update `IMPLEMENTATION_STATUS.md`, `PRODUCTION_READINESS_MATRIX.md` and `CAPABILITY_EVIDENCE_MATRIX.md` whenever a workstream is promoted.
