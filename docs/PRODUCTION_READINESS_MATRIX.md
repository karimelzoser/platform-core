# Production Readiness Matrix

This matrix separates repository implementation from deployment and final production acceptance. A green branch or preview is evidence only for its own gate.

**Overall release state:** IN PROGRESS

**Reviewed `main`:** `31f82141abbb9b8a955b7b0e6ba0b45308b2d561` — merged Sales production closure; merge commit records green Continuous Integration #651. Recovery previously passed CI #551 (`38153985259`).

**Local branch:** `codex/campaigns-production-closure-20261213` at `bfa91ac` (unpushed, reconciled 2026-12-14): workstreams 1–22 implemented locally with unit evidence; exact-head CI, live DB/RLS/browser proof, real providers and deploy owed across the board. Per-item have/owed: `docs/RELEASE_ACCEPTANCE.md`.

**Current product workstream:** release-acceptance preparation (queue item 23). Sales is a COMPLETE repository gate on main; Campaigns is implemented locally on the branch — neither is in progress/not started.

**Requested Render preview:** EXTERNAL/BLOCKED — isolated Postgres creation in the connected Render workspace currently requires payment information. No Render URL is claimed until a real deployment exists.

## Status vocabulary

- **COMPLETE repository gate** — defined repository scope passed exact-revision evidence.
- **FOUNDATION** — reusable substrate exists; production closure remains.
- **IN PROGRESS** — active implementation/verification remains.
- **IMPLEMENTED LOCALLY** — code + unit tests verified locally on the unpushed branch; exact-head CI, live DB/RLS/browser proof and deploy still owed. Never production evidence.
- **NOT STARTED** — no release-acceptable closure yet.
- **EXTERNAL** — credential/certification/commercial/legal/hosting/deployment input is required and cannot be fabricated.

## Core platform

| Capability                           | Repository state                | Deployment/production boundary                                                                             |
| ------------------------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| PostgreSQL / migrations / tenant RLS | FOUNDATION                      | previous-release upgrade, backup/restore/PITR and capacity evidence remain                                 |
| RBAC / OPA / approvals               | FOUNDATION                      | product-wide adversarial authorization and privileged admin closure remain                                 |
| Idempotency / audit / outbox         | FOUNDATION                      | operational remediation, concurrency and ambiguous-provider closure remain                                 |
| Temporal                             | IMPLEMENTED LOCALLY (increment) | shared policy/heartbeat/isolation/stuck-items local; workflow families + replay/restart CI evidence remain |
| Usage / metering source ledger       | IMPLEMENTED LOCALLY (increment) | plans/quotas/invoices local (0059); payment provider/dunning/tax remain external/owed                      |
| Observability contracts              | IMPLEMENTED LOCALLY (increment) | logging/metrics/traces/alerts local (0062); live scrape/alert proof + Prometheus/Grafana deploy remain     |
| Shared design system                 | IMPLEMENTED LOCALLY (increment) | real i18n + shell/core bilingual local; ~68 files of strings + browser/visual proof remain                 |
| Dependency / image security          | FOUNDATION                      | every release candidate must repeat mandatory dependency/image gates                                       |

## Business capabilities

| Capability                        | Repository state         | Remaining boundary                                                                                            |
| --------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| CRM / Customer 360                | FOUNDATION               | final maintenance/identity-resolution/search/bulk/UX/governance closure                                       |
| Inbox / Messaging / Tickets / SLA | FOUNDATION               | real channels, final support/SLA behavior and dedicated browser closure                                       |
| Commerce / Orders                 | COMPLETE repository gate | real Shopify/WooCommerce/payment/provider execution and commercial edge cases                                 |
| Shipping                          | COMPLETE repository gate | real carriers/labels/tracking/address data and complete durable workflows                                     |
| Identity / Team / Organization    | COMPLETE repository gate | production browser session/MFA/invitation-delivery and product-wide identity UX                               |
| Self-service onboarding           | COMPLETE repository gate | config compiler/simulation, final AR copy and production activation journey                                   |
| Returns / Exchanges / Refunds     | COMPLETE repository gate | real payment/provider transports and complete durable orchestration                                           |
| Recovery                          | COMPLETE repository gate | real delivery/provider staging, cross-product analytics/ROI and release-wide hardening                        |
| Sales                             | COMPLETE repository gate | merged `31f8214…`, CI #651 recorded on the merge commit; real downstream provider/AI/analytics remain later   |
| Campaigns                         | IMPLEMENTED LOCALLY      | exact-head CI + merge, real provider/template broadcast initiation, bounce/click receipts, EN/AR copy closure |

## Orchestration and configuration

- **Business Temporal closure — IMPLEMENTED LOCALLY (increment):** shared workflow policy, heartbeat/classified failures, continue-as-new guard, processor isolation, stuck-items. Complete workflow families and replay/restart CI evidence remain.
- **Automation Studio — IMPLEMENTED LOCALLY (foundation, 0051).** Live DB/NATS/approval/browser proof remains.
- **Configuration compiler — IMPLEMENTED LOCALLY (foundation, 0052).** HIGH surfaces pending approval-delegation design; live proof remains.
- **Configuration simulation — IMPLEMENTED LOCALLY.** Browser proof and wider trace coverage remain.

## Integrations

- **Connector/webhook/sync/provider-action infrastructure — FOUNDATION** (on main) plus branch increment.
- **Development fixtures — deterministic CI only; never production evidence.**
- **Protected production secret resolver — IMPLEMENTED LOCALLY** (typed `secret://` references, env backend, rotation versions, fail-closed). External secret manager remains.
- **WhatsApp Cloud adapter — IMPLEMENTED LOCALLY** (0053; per-connection webhook verification, send text/template/media). Meta staging certification remains EXTERNAL.
- **Instagram / Messenger / Email / Web Chat / API transports — NOT COMPLETE.**
- **Production Shopify / WooCommerce — NOT COMPLETE.**
- **Launch carriers / payment providers — EXTERNAL selection/credentials plus implementation/staging proof required.**

## AI

- **AI typed tools — IMPLEMENTED LOCALLY (foundation, 0054).** Larger catalog + live proof remain.
- **AI Gateway — IMPLEMENTED LOCALLY (increment).** CI ruff/pytest, real provider, durable budgets remain.
- **Knowledge / RAG — IMPLEMENTED LOCALLY (foundation, 0055).** Real embedder/reranker, upload extraction, live pgvector proof remain.
- **AI evaluation — IMPLEMENTED LOCALLY (EN/AR harness).** Release-gate wiring remains.
- **AI Operators — IMPLEMENTED LOCALLY (foundation, 0056).** Real provider, channel wiring, eval gating remain.

## Commercial/data platform

- **Custom Data — IMPLEMENTED LOCALLY (foundation, 0057).** Import/export, automation/AI exposure, views remain.
- **Analytics / ROI — IMPLEMENTED LOCALLY (increment, 0058).** Exports, attribution models, funnels remain.
- **Billing / Metering — IMPLEMENTED LOCALLY (increment, 0059).** Payment provider EXTERNAL; dunning/tax/proration remain.
- **Developer Platform — IMPLEMENTED LOCALLY (foundation, 0060).** OAuth/SDKs/sandbox remain.
- **Admin Control Center — IMPLEMENTED LOCALLY (increment).** Live proof, invitation email remain.
- **Data Governance — IMPLEMENTED LOCALLY (increment, 0061).** Legal hold/DPA/residency/backup propagation remain.

## Product / operations

- **English / Arabic UX — IMPLEMENTED LOCALLY (increment 1):** real i18n foundation, shell/core bilingual; remaining strings and browser/visual/RTL/mobile closure remain.
- **Production browser authentication — INCOMPLETE:** authorization-code/PKCE, refresh/expiry/logout, CSRF/origin, MFA enrollment/recovery and invitation delivery remain.
- **Adversarial application security — IMPLEMENTED LOCALLY (increment):** adversarial suite + fixes landed; dependency audit/image scans in CI and 13 threat-model residuals remain.
- **Render development preview — EXTERNAL/BLOCKED:** connected workspace is available, but creating the requested isolated Postgres currently returns `402 Payment information is required`; no deployment is claimed.
- **Production observability — IMPLEMENTED LOCALLY (increment); live proof remains.**
- **Performance / SLO / capacity — IMPLEMENTED LOCALLY (increment, 0063); DB-backed load/soak remains.**
- **Backup / restore / rollback — IMPLEMENTED LOCALLY (repo-side as code); first real deploy + drill on real backup remain.**
- **Immutable production topology/images — FOUNDATION only; registry publishing remains.**
- **Complete release acceptance — preparation IMPLEMENTED LOCALLY (`docs/RELEASE_ACCEPTANCE.md`); not run on a final candidate.**

## Exact repository evidence

- Identity merged baseline: `63bdb1bf5127684f2d15fb2a4dc05157af724617`.
- Onboarding merged baseline: `9728098275ff42cf7397ea153a6b5a5026bf1a66`; main CI #505 green.
- Returns merged baseline: `01b48010b749bc780bfbd21afb464e91553b26d5`; main CI #528 green.
- Recovery merged baseline: `9c1dfd7d51d8e21f5ab5209c5a413b81105cdf4f`; main CI #551 (`38153985259`) green.
- Sales merged baseline/current reviewed main: `31f82141abbb9b8a955b7b0e6ba0b45308b2d561`; merge commit records green CI #651.
- Branch `codex/campaigns-production-closure-20261213` local head `bfa91ac`: items 1–22 implemented locally, exact-head CI evidence pending; local validation baseline in `docs/RELEASE_ACCEPTANCE.md`.

## Release blockers

PRENEURA is not production-ready while any of these remain true:

1. a mandatory product workstream is open;
2. an advertised provider exists only as a fixture;
3. required long-running paths lack complete Temporal workflow/activity evidence;
4. production browser authentication/session/MFA flows are incomplete;
5. AI tools/providers/operators lack typed authorization/evaluation gates;
6. EN/AR responsive/a11y release journeys are incomplete;
7. critical/high dependency/image/application-security blockers remain;
8. realistic SLO/load/soak/failure evidence is absent;
9. production observability/alerts/runbooks are incomplete;
10. backup/restore/upgrade/rollback/UAT/immutable release evidence is incomplete.

Every workstream closure must update this matrix and `CAPABILITY_EVIDENCE_MATRIX.md` with exact evidence without inflating production claims.
