# Immutable Release Acceptance

Queue item 23. This is the single checklist that decides whether PRENEURA may
be called production-ready. It does not replace `docs/RELEASE_CHECKLIST.md`
(the per-deploy evidence list) or `docs/TESTING_AND_ACCEPTANCE.md` (the test
strategy); it maps every queue item to the evidence that closes it and records,
honestly, what is already in hand and what is still owed.

## The acceptance rule

Acceptance = **all** evidence below green on **one exact SHA** (the release
candidate), with the run IDs, image digests and drill reports recorded against
that SHA. Evidence from different SHAs never combines. A local pass, a fixture,
a preview, an old-SHA CI run or a merged repository gate is evidence only for
its own row — never for production.

Until that happens the release state is **IN PROGRESS** and nothing in this
repository may be described as production-proven or CI-proven beyond the exact
runs named in `docs/IMPLEMENTATION_STATUS.md`.

## Status vocabulary

- **Implemented locally** — code + unit tests verified on a developer machine;
  no exact-head CI, live DB/RLS, browser or deploy proof yet.
- **CI-owed** — needs the exact-head GitHub Actions run (all jobs below).
- **Deploy-owed** — needs merge, VPS deploy and smoke on the deployed SHA.
- **External** — needs credentials, certification, DNS, commercial or legal
  input that must never be fabricated.

## Evidence required on the release candidate

| #   | Evidence                                                                                                                                                 | Exact command / source                                                                                                                          |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Format, lint (0 errors), recursive unit tests, typecheck + build, migration checksums                                                                    | `pnpm format:check` · `pnpm lint` · `pnpm -r --no-bail --if-present test` · `pnpm typecheck` · `pnpm build` · `pnpm migration:verify`           |
| E2  | CI quality job incl. dependency audit (high+)                                                                                                            | GitHub Actions `quality` job; locally `pnpm security:dependencies`                                                                              |
| E3  | Integration: clean migration chain 0001→head, two-tenant RLS negatives, application lifecycles, Temporal durability/replay/restart                       | GitHub Actions `integration` job (`scripts/integration/test-migrations.sh`, `test-temporal-durability.sh`)                                      |
| E4  | Browser e2e EN + AR/RTL + mobile on the disposable preview, zero console errors                                                                          | `PREVIEW_E2E=1 E2E_BASE_URL=http://127.0.0.1:3000 pnpm --filter @platform/web test:e2e` (CI runs this inside `integration`)                     |
| E5  | API + hosted-preview images build; Trivy high/critical clean                                                                                             | GitHub Actions `api-image`, `hosted-preview-image` jobs                                                                                         |
| E6  | AI gateway ruff + pytest                                                                                                                                 | GitHub Actions `ai-gateway` job; locally `cd apps/ai-gateway && ruff check . && pytest -q`                                                      |
| E7  | Secret scan clean                                                                                                                                        | GitHub Actions `secret-scan` job                                                                                                                |
| E8  | VPS package builds from the exact ref                                                                                                                    | GitHub Actions `vps-package` workflow                                                                                                           |
| E9  | Ops shell suites: migrator stub tests, deploy/backup/restore-drill stub tests                                                                            | `sh scripts/vps/apply-migrations.test.sh` · `sh scripts/vps/ops.test.sh`                                                                        |
| E10 | Perf smoke + SLO/burn-alert drift guard; DB-backed load/soak on a disposable stack                                                                       | `pnpm perf:smoke` · `node scripts/perf/run.mjs` (refuses production hostnames; see `scripts/perf/README.md`, `docs/SLO.md`, `docs/CAPACITY.md`) |
| E11 | Deploy smoke on the VPS: backup-first deploy, tracked migrator, health/readiness, surface smoke, rollback rehearsal                                      | `scripts/vps/deploy.sh` + `scripts/vps/smoke.sh` per `docs/DEPLOYMENT_AND_DR.md` and `docs/RELEASE_CHECKLIST.md`                                |
| E12 | Restore drill with measured RPO ≤ 24h / RTO ≤ 4h from a real backup; previous-release upgrade + image rollback drill                                     | `scripts/vps/restore-drill.sh`, `scripts/vps/rollback.sh`                                                                                       |
| E13 | Real staging providers for every advertised channel (no fixtures): send/receive/webhook/receipt proof per provider                                       | Authorized staging accounts; evidence recorded per provider in `docs/CAPABILITY_EVIDENCE_MATRIX.md`                                             |
| E14 | Security closure: adversarial suite green, dependency/image gates, threat-model residuals either fixed or explicitly accepted                            | `docs/SECURITY.md` residuals list; E2/E5/E7                                                                                                     |
| E15 | UAT + launch verification: owner walkthrough EN/AR on the deployed candidate, DNS/TLS/Keycloak login, monitoring/alert delivery proven with a test alert | Manual, recorded with date + SHA                                                                                                                |

## Queue items 1–23: required evidence, have / owed

Local head at last reconciliation: `92304ca` on
`codex/campaigns-production-closure-20261213` (unpushed stack on top of merged
Sales main `31f8214`). Every item below is **CI-owed and deploy-owed** unless
stated otherwise; "have" means implemented locally with unit evidence only.

| Item | Workstream                    | Have (local)                                                                                                                                               | Owed before acceptance                                                                                                                                                                                                                                         |
| ---- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Campaigns                     | Full domain (0048/0049), consent freeze/recheck, approval-gated launch, dispatch saga, Temporal coordination, `/campaigns` UI, RLS/lifecycle/browser specs | E1–E8 on exact head, merge + main verification, real provider/template broadcast initiation, bounce/click receipts, EN/AR copy closure (E13)                                                                                                                   |
| 2    | CRM / Inbox / Tickets / SLA   | Search/filter/pagination with totals, inbox name/preview/awaiting-reply, per-user read/unread (0050), ticket SLA summary                                   | Live-DB/RLS proof (E3), browser pass (E4); remaining: media/read receipts, identity-resolution queue, bulk maturity, saved views, templates, ticket categories/tasks/linking, SLA business-hours/escalation/notifications, Customer 360 timeline/merge/consent |
| 3    | Temporal / durability         | Shared workflow policy, heartbeat + classified failures, continue-as-new guard, processor isolation, stuck-items surface                                   | Replay/restart/duplicate-start evidence in CI (E3); remaining workflow families (orders, shipping/rescue, returns, campaigns, automation), reconciliation scan                                                                                                 |
| 4    | Automation Studio             | Versioned definitions, allowlisted canonical actions, durable idempotent runs, builder-lite UI (0051)                                                      | Live DB/NATS/approval/browser proof (E3/E4); richer triggers/branches/waits, run operations UX                                                                                                                                                                 |
| 5    | Configuration compiler        | Blueprints/bundles, plain diff, digest-bound approved apply/rollback via canonical commands (0052)                                                         | Live DB/RLS/approval/browser proof; HIGH surfaces deliberately excluded pending approval-delegation design                                                                                                                                                     |
| 6    | Configuration simulation      | Side-effect-free simulation + automation test-run sharing evaluator semantics                                                                              | Browser proof (E4); wider synthetic-trace coverage                                                                                                                                                                                                             |
| 7    | Production connectors         | Protected secret resolver, real WhatsApp Cloud adapter with per-connection webhook verification, commit-first ordering (0053)                              | **External:** Meta staging certification with real credentials (E13); IG/Messenger/Email/Web Chat/Shopify/WooCommerce/carrier/payment adapters, OAuth lifecycle, external secret manager                                                                       |
| 8    | AI typed tools                | Versioned allowlisted registry, tenant grants (0054), approval-parked execution via canonical commands                                                     | Live DB/browser proof; larger catalog                                                                                                                                                                                                                          |
| 9    | AI Gateway                    | Authenticated policy/budget routing, provider abstraction with fallback/breaker, tool proposals, redacted cost telemetry                                   | CI ruff+pytest (E6), real provider proof (E13), durable budgets + `ai.model.*` meter migration, API caller wiring                                                                                                                                              |
| 10   | Knowledge / RAG + evaluation  | Access-scoped ingestion/retrieval with citations, injection scan, EN/AR eval harness (0055)                                                                | Live DB/RLS/pgvector/browser proof; real embedder/reranker, file-upload extraction                                                                                                                                                                             |
| 11   | AI Operators                  | Ten operators, controlled modes, tool/knowledge scope, caps, kill switch, evidence traces (0056)                                                           | Real provider, more catalog tools, channel wiring, eval gating, live DB/browser proof                                                                                                                                                                          |
| 12   | Custom Data                   | Typed objects/fields/records via canonical commands, tenant RLS (0057), `/custom-data` UI                                                                  | Import/export, automation triggers, AI exposure, views, live DB/browser proof                                                                                                                                                                                  |
| 13   | Analytics / ROI               | 28 grounded metrics, tenant-scoped query API, honest ROI states, `/analytics` UI (0058)                                                                    | Exports, attribution models, funnels, live DB/browser proof                                                                                                                                                                                                    |
| 14   | Billing / metering            | Plans/entitlements, quota enforcement, cost writing, invoices (0059), `/billing` UI                                                                        | **External:** payment provider; dunning/tax/proration, messaging meter writer, automation quota gate, live DB/browser proof                                                                                                                                    |
| 15   | Developer Platform            | Scoped API keys, signed outbound webhooks with SSRF guard, catalog/OpenAPI (0060), `/developers` UI                                                        | OAuth/SDKs/sandbox, connection pinning, live DB/browser proof; webhook signing master env must be provisioned at deploy (fail-closed 503 otherwise)                                                                                                            |
| 16   | Admin Control Center          | Tenant overview, canonical controls, audit viewer, honest health, `/admin` UI                                                                              | Live DB/browser proof, invitation email sending; cross-tenant super-admin explicitly future                                                                                                                                                                    |
| 17   | Data Governance               | Customer export/erasure, consent, retention with floors, classification gate (0061), `/governance` UI                                                      | Legal hold/DPA/residency/backup-erasure propagation, live DB/browser proof                                                                                                                                                                                     |
| 18   | Full product UX (EN/AR)       | Real i18n foundation (269-key typed catalog, parity compile-enforced), shell/core surfaces bilingual, RTL/a11y pass                                        | ~68 files / ~1,506 hardcoded strings in later increments (`docs/UX_I18N.md`); browser/visual/RTL/mobile proof (E4)                                                                                                                                             |
| 19   | Security hardening            | Adversarial suite; escalation/approval-precedence/JWT/sanitizer/SSRF/upload fixes; threat model with 13 residuals                                          | Dependency audit (E2, egress-blocked locally), image scans (E5), residual closure or explicit acceptance (E14); cached-image manifest gap below                                                                                                                |
| 20   | Observability                 | Structured redacted logging, protected `/metrics`, trace propagation, health/readiness, 13 alert rules + runbook (0062)                                    | Live scrape/alert/OTLP proof, Prometheus/Grafana deploy + compose wiring, log shipping/rotation                                                                                                                                                                |
| 21   | Performance / SLO / capacity  | Typed SLOs + burn alerts, load harness, hot-path fixes, capacity model (0063)                                                                              | DB-backed load/soak on disposable stack (E10), live SQL proof in CI                                                                                                                                                                                            |
| 22   | Deployment / DR               | Canonical backup-first deploy, backup/DR as code, restore drill, release checklist (repo-side)                                                             | First real deploy + secret seeding (E11/E12), **External:** DNS/Traefik/Keycloak public access, offsite target/key custody/timers, registry publishing, PITR decision                                                                                          |
| 23   | Release acceptance (this doc) | This checklist, reconciled queue/status/matrices, surface e2e spec, local validation baseline below                                                        | Everything above green on one exact SHA (E1–E15)                                                                                                                                                                                                               |

Cross-cutting owed on every row: exact-head CI (E2/E3/E5/E6/E7/E8), live
DB/RLS proof for migrations 0048–0067 (integration RLS scripts now exist
and are wired into `test-migrations.sh` for campaigns, configuration,
observability, automation, AI tools, knowledge, operators, custom-data,
billing, developer and governance; the proof itself is still CI-owed),
browser proof (E4), merge, deploy (E11).

## E2E inventory and gaps

Existing preview specs (`apps/web/e2e/`, disposable loopback preview only,
`PREVIEW_E2E=1` + owner credentials): `campaigns`, `crm`, `onboarding`,
`orders`, `recovery`, `returns`, `sales`, `shipping` — each a protected
mutation journey with responsive/RTL evidence.

Added in this slice: `surfaces-preview.spec.ts` — read-only critical-surface
smoke for shell navigation, inbox, approvals, automations, configuration,
knowledge, operators, custom-data, analytics, billing, developers, admin and
governance (heading visible, no console errors, no approval-ID paste text),
plus the Arabic toggle (dir/lang flip, Arabic inbox/approvals headings,
persistence across navigation, mobile viewport).

Still missing (mutation journeys, need seeded preview data + a second
approver identity): approvals decide/execute, automation publish→run,
configuration apply/rollback, knowledge ingest→cited answer, operator
mode/kill-switch, custom-data create/record, billing plan change park,
developer key create/revoke + webhook delivery, admin controls, governance
export/erasure, inbox reply/read-state. Live-stack needs for any of these:
disposable preview stack up (`scripts/preview/up.sh`), seeded owner + approver
users, loopback `E2E_BASE_URL`, Playwright browser installed; CI already wires
this inside the `integration` job.

## Local validation baseline

Recorded 2026-12-14 on local head `92304ca` (44 unpushed slices on top of
remote-equivalent `1c480d8` / PR #28 head `87efdd40`) plus two uncommitted
small fixes found by this run: governance classification for the 0066/0067
tables (`commerce.sync_command_applications`,
`ai.operator_channel_triggers`, `ai.operator_eval_results`) and an
`assert.ok(support)` guard in `apps/api/src/ai-operators.service.test.ts`
(2 TS18048 errors). Local evidence only — it does not satisfy
E2/E3/E5/E6/E7/E8/E11–E15.

| Check                                                              | Command                                   | Result                                                                                 |
| ------------------------------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------- |
| Format                                                             | `pnpm format:check`                       | Pass                                                                                   |
| Lint                                                               | `pnpm lint`                               | Pass — 0 errors, 159 warnings                                                          |
| Unit tests (recursive, no-bail)                                    | `pnpm -r --no-bail --if-present test`     | **624/624 pass** after fix (api 228, web 54, worker 49, packages 293; 23 workspaces)   |
| Typecheck + build                                                  | `pnpm typecheck` (builds first)           | Pass, exit 0 after fix                                                                 |
| Migration checksums                                                | `pnpm migration:verify`                   | Pass — immutable checksums verified (0001–0067)                                        |
| Security scripts                                                   | `node --test scripts/security/*.test.mjs` | **7/7 pass** (cached-image manifest gap closed in `420df75`)                           |
| Dependency audit                                                   | `pnpm audit --audit-level high`           | Not run — registry audit endpoint returns 403 from this network; CI-owed (E2)          |
| Migrator stub tests                                                | `sh scripts/vps/apply-migrations.test.sh` | **42/42 pass** (probes incl. 0064–0067)                                                |
| Ops stub tests                                                     | `sh scripts/vps/ops.test.sh`              | **72/72 pass**                                                                         |
| Perf smoke                                                         | `pnpm perf:smoke`                         | **4/4 pass**                                                                           |
| AI gateway                                                         | `python3 -m compileall apps/ai-gateway`   | py_compile pass (13 files); ruff/pytest (55 tests) not installed locally; CI-owed (E6) |
| Integration DB/RLS/Temporal, browser e2e, image scans, secret scan | CI jobs                                   | Not run locally; CI-owed (E3/E4/E5/E7)                                                 |

Batch-push readiness (2026-12-14, no push made): 538 files changed vs
remote-equivalent `1c480d8` (537 existing + 1 deletion
`apps/web/app/direction-control.tsx`), 5.27 MiB total, no file >1 MiB
(largest `apps/web/app/i18n/messages.ts` 343 KB), no `.env` files (only
`.env.example` ×2), `.github/workflows/ci.yml` unchanged in the stack and
excluded from any push (GitHub App lacks workflows permission).
Secret-shaped scan: hits only in `*.test.ts` fixtures (9 files).

## Known gaps found by this baseline

1. ~~**Cached API image manifest**~~ — closed in `420df75` (9 missing
   `packages/*/package.json` COPY lines added to `docker/Dockerfile.api`);
   security suite now 7/7 locally, `api-image` CI job still owed (E5).
2. ~~**Integration RLS scripts missing**~~ — closed repo-side 2026-12-14:
   two-tenant negatives for automation (0051), AI tools (0054), knowledge
   (0055), operators (0056), custom-data (0057), billing (0059), developer
   (0060) and governance (0061) exist in `tests/integration/*-rls.sql` and
   are wired into `scripts/integration/test-migrations.sh`; E3 still needs
   the CI `integration` job to run them against real Postgres.
3. **Lint warnings** (159, mostly `security/detect-object-injection`) are
   not errors and do not block E1, but the count should not grow; triage
   before acceptance.

## Recording acceptance

When a candidate is cut: record its full SHA here with the E1–E15 evidence
links (CI run IDs per job, image digests, drill report paths, provider staging
proof, UAT sign-off). Any later commit — even docs-only — is a new candidate
for the rows it touches. No partial acceptance, no waivers by silence: a row
is closed only by its evidence or by an explicit, dated owner waiver recorded
here.
