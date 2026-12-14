# Security model

Threat model and control map for the AI PRENEURA platform (queue item 19,
adversarial evidence increment, 2026-12-14). This document states what is
defended, where the defense lives in code, and — explicitly — what is not
yet defended. It must not be read as a production-readiness claim: provider
certification, DNS, and several residuals below are still open.

## Assets

- Tenant business data (CRM, conversations, orders, campaigns, knowledge,
  custom data) and its isolation between tenants.
- Identities and privilege: memberships, roles, permissions, approvals.
- Credentials: Keycloak tokens, tenant API keys, webhook signing secrets,
  provider secret references, the webhook signing master.
- Money-moving and irreversible actions (refunds, sends, exports, erasure).
- Availability of the API/webhook ingress and integrity of audit/outbox
  evidence.

## Actors

| Actor                     | Trust                                                  | Entry                                           |
| ------------------------- | ------------------------------------------------------ | ----------------------------------------------- |
| Anonymous internet        | none                                                   | webhook ingress, health, auth redirects         |
| Authenticated tenant user | tenant-scoped, permission-scoped                       | web (OIDC cookies) → API bearer + `x-tenant-id` |
| Tenant API key            | tenant-scoped, scope-scoped SERVICE                    | API bearer `prn_live_…`                         |
| AI operator / typed tools | per-tenant AI identity, one tool permission            | canonical commands only                         |
| Automation runtime        | per-automation service identity, published permissions | canonical commands only                         |
| Provider webhooks         | per-connection signature                               | `/v1/webhooks/:connector/:connection`           |
| Platform operator         | deployment env, DB migrator role, VPS                  | compose/Caddy, migrations                       |
| Malicious tenant insider  | holds some permissions, attacks upward/sideways        | all of the above                                |

## Boundaries and controls (mapped to code)

### Authentication

- Keycloak JWT verified against JWKS, issuer + audience pinned, algorithms
  allowlisted (`RS256/PS256/ES256`), `exp`/`sub` required
  (`packages/auth`). Web session cookies are httpOnly, SameSite=Lax,
  Secure in production, OIDC state + PKCE S256 (`apps/web/app/auth`).
- Tenant context is resolved from membership, never trusted from the
  header alone; API keys resolve their own tenant and an `x-tenant-id`
  hint must match it (`apps/api/src/authenticated-context.service.ts`,
  `apps/api/src/developer.service.ts`). Tenant MFA policy can require
  stronger authentication for privileged roles; changing it is CRITICAL
  risk and itself requires MFA.
- Production config fails closed: `APP_ENV` required, development
  fixtures/fake embedder/fake operator refused in production, public
  plaintext-HTTP OPA/Keycloak/gateway/CORS endpoints refused (internal
  container endpoints allowed) (`apps/api/src/config.ts`,
  `apps/worker/src/config.ts`).

### Authorization, approvals, tenant isolation

- Every state-changing actor converges on `CommandExecutor`
  (`packages/command-execution`): RBAC permission → OPA decision →
  approval gate for HIGH/CRITICAL → tenant transaction → idempotency
  reserve → approval consume → domain write → audit → outbox.
  `requires_approval` takes precedence over `allow` in the authorizer, so
  a contradictory policy response cannot skip the gate
  (`packages/authorization`).
- Two-person rule: approvals are requester-bound by digest, the requester
  cannot decide, deciding requires both `policy.approvals.decide` and the
  underlying action permission, only the requester may execute, and the
  decider never can. Consumption re-checks all of this atomically in the
  mutation transaction.
- PostgreSQL RLS is the final isolation boundary; runtime role is
  asserted `NOBYPASSRLS`/non-owner at boot in production
  (`packages/database`, API bootstrap). Approval lookups additionally
  filter by tenant explicitly (defense in depth).
- Privilege-escalation guards (`apps/api/src/identity.service.ts`):
  nobody can grant a permission they do not hold — via role create/update,
  member role assignment, or invitation roles; members cannot change
  their own roles or suspend/remove themselves; the last active owner
  cannot be removed, suspended, or stripped of the owner role. A DB
  trigger additionally requires `organization.roles.manage` for
  privileged role assignment (migrations 0038/0040).
- API keys: salted-hash storage, shown once, scopes must be held by the
  creator and never include key/webhook management, approval decisions,
  role/member management, secret rotation, billing, governance, or
  customer export/delete (`packages/developer`). Keys flow through the
  same command path as humans.
- AI/automation: allowlisted typed tools/actions only, tenant config can
  only narrow operator definitions, automation publish requires the
  publisher to hold every action permission, HIGH actions park for human
  approval under the service identity. No actor executes provider calls
  directly.

### Idempotency and replay

- Fingerprint binds action + resource + actor + input; keys are
  16–200 chars; cross-actor/cross-resource reuse conflicts instead of
  replaying another execution's result. Generated-resource creates bind
  type/actor/input only, by design.
- Outbound webhook signatures are HMAC-SHA256 over `timestamp.body` with
  a 5-minute verify tolerance (`packages/developer`). Inbound provider
  webhooks verify per-connection secrets, dedupe by delivery id in a
  ledger, and answer uniformly (unknown/disabled/bad-signature/malformed
  are indistinguishable, including malformed connection ids).

### Injection, SSRF, uploads, payload abuse

- SQL is parameterized everywhere (Kysely `sql` templates); search uses
  escaped LIKE patterns with `escape '\'`; list filters/sorts are
  allowlisted and bounded (`apps/api/src/list-query.ts`).
- Outbound webhook URLs: HTTPS only, ports 443/8443, no credentials,
  public-IP/hostname screening including IPv4-mapped/Teredo/6to4/ORCHID
  IPv6, delivery-time DNS resolution check (every address must be
  public), redirects not followed, timeouts (`packages/developer`,
  `apps/worker/src/developer-webhook-processor.ts`). Provider callback
  registration rejects intranet/metadata hostnames
  (`apps/api/src/integration.service.ts`).
- Media uploads: content-type allowlist (no SVG/HTML), magic-byte
  verification against the claimed type, tenant-root path containment,
  700 KB development cap (`packages/media`, `apps/api/src/media.*`).
- Bodies are capped at 1 MiB; command input nesting is depth-bounded
  before fingerprinting; automation definitions are depth-bounded before
  recursive validation; audit sanitization is depth/cycle-bounded.
- Rate limiting: fixed-window per-IP global/webhook/auth/API-key buckets
  before signature work, bounded limiter memory under key rotation,
  `TRUST_PROXY` off by default so `X-Forwarded-For` spoofing cannot
  rotate identity (`apps/api/src/http-abuse-controls.ts`).
- Security headers on API (CSP `default-src 'none'`, frame deny, nosniff,
  no-store, HSTS in production) and web (frame/base/object/form CSP,
  nosniff, referrer/permissions policy; HSTS at the Caddy TLS ingress).
  CORS is deny-by-default with an explicit origin allowlist.
- CSV export neutralizes spreadsheet formula injection including
  whitespace-prefixed cells (`packages/crm`).

### Secrets and leakage

- Provider credentials are typed `secret://` references only; raw-token
  shaped values are rejected before persistence. Webhook signing secrets
  are derived (HMAC of master + tenant + subscription + salt), never
  stored. API keys are salted hashes.
- Audit and outbox payloads pass `sanitizeForAudit`: credential-shaped
  keys and credential-shaped values under innocuous keys (platform API
  keys, `whsec_…`, bearer tokens, JWTs, URL userinfo passwords, common
  provider prefixes) are redacted. Webhook ingress stores only an
  allowlist of headers.
- Development connector fixtures use publicly known secrets and are
  refused when `APP_ENV=production`; the production registry contains
  zero development connectors (tested).

### Evidence

- `apps/api/src/security-adversarial.test.ts` — attack attempts against
  the policy layer: cross-tenant commands, grant widening, self-approval,
  API-key scope widening, operator/automation widening, prototype-chain
  field access, idempotency binding, LIKE/CSV injection, SSRF variants,
  signature forgery/replay, uniform webhook errors, XFF spoofing,
  limiter memory bound, secret leakage, deep payloads, path traversal,
  upload content mismatch.
- `packages/auth/src/jwt-adversarial.test.ts` — expired/exp-less/
  wrong-aud/wrong-iss/`alg=none`/tampered tokens against a local JWKS.
- RLS + lifecycle integration suites (CI) for SQL-level tenant isolation;
  `scripts/security/*.test.mjs` for dependency/migration boundary checks.

## Residual risks (honest list)

1. **DNS rebinding race (outbound webhooks).** Delivery resolves and
   range-checks DNS, then the HTTP client re-resolves at connect; a
   TTL-0 rebinding between check and connect is not closed until
   connection pinning (custom dispatcher) lands.
2. **Per-instance rate limiter.** Counters are in-process: N replicas
   multiply limits, restarts reset them, and web server-side calls
   aggregate under one source IP. Move to Valkey before multi-replica or
   broader public exposure. `TRUST_PROXY=true` is only safe when the API
   is reachable exclusively through the trusted ingress; otherwise XFF
   spoofing rotates limiter identity.
3. **Check-then-act quotas.** Billing quota checks resolve before work
   and meter after; concurrent bursts can overshoot a cap by the
   in-flight amount. Hard caps need atomic reservation.
4. **OPA policy is a risk-tier stub.** LOW/MEDIUM + permission allows;
   HIGH/CRITICAL requires approval. No amount thresholds, actor-type,
   MFA-assurance, or resource-state rules yet; policy lives in
   `docs/production-reference/`, has no Rego unit tests, and
   `policy_version` is not pinned/checked by the client. Reads are
   RBAC-only and mostly unaudited (exports/governance excepted).
5. **Approval snapshots store raw command input** (needed to execute
   provider actions after approval). Snapshots are not exposed by the
   approvals list API, but they are a sensitive store: retention/erasure
   coverage and field-level redaction for non-executable inputs are owed.
6. **AI service identity is tenant-wide** (`ai:<tenantId>`), so approval
   binding distinguishes the AI identity from humans but not one
   operator/run from another within a tenant. API keys and automations
   bind per key/automation.
7. **Media path is development-grade.** Uploads bypass the command
   executor (hand-rolled audit, no outbox/idempotency), storage is local
   disk, and there is no AV scanning or per-tenant quota. Content-type
   sniffing now gates what is stored; nothing serves the bytes yet —
   when serving lands it must use safe content-disposition + signed URLs.
8. **Idempotent replay after revocation.** Permission is re-checked on
   replay, but resource-level access is not; within the 24 h window a
   revoked-but-still-permitted actor can re-read their own stored result.
9. **Webhook timing side channel.** Unknown connections return faster
   than signature verification; responses are uniform but timing is not
   fully equalized. Inbound Meta webhooks have no signed timestamp;
   replay defense is the dedupe ledger plus optional per-connection
   payload-timestamp tolerance.
10. **Web CSP has no strict `script-src`** (Next.js inline bootstrap);
    framing/base/object/form are locked down, XSS defense rests on React
    escaping + httpOnly cookies until nonce-based CSP lands.
11. **Supply chain.** `pnpm audit` has one ignored CVE
    (`CVE-2026-93687`, see `package.json` auditConfig — expiry/owner
    review owed); CI actions are tag-pinned, secret scanning is
    verified-only, and image scanning does not cover every image. CI
    changes are outside this slice's authority.
12. **FORCE RLS coverage.** Newer tables use `FORCE ROW LEVEL SECURITY`;
    older tables rely on the runtime role being non-owner/`NOBYPASSRLS`,
    which is boot-asserted in production but not forced per-table.
13. **Transport inside the deployment network is plaintext** (OPA,
    Keycloak JWKS, Postgres, NATS over container networking). Production
    config now refuses public plaintext endpoints, but a compromised
    container on the internal network can still observe internal traffic;
    mTLS/service auth between internal services is owed (AI gateway
    already requires a service token from the API).
