# Admin Control Center (workstream 16, first increment)

Tenant-scoped operational visibility and audited controls for one
organization. The admin center aggregates and controls existing systems;
it owns no business state, adds no tables, and never bypasses canonical
commands. No migration was needed: `admin.settings.read` /
`admin.settings.manage` / `audit.read` already exist in the permission
catalog (migration 0002), and every section reads existing tenant rows.

## Scope boundary: no cross-tenant super-admin

This increment is deliberately **tenant admin only**. A platform-operator
view across tenants is a separate, future workstream and is not built
here, because:

- every existing isolation boundary (RLS `tenant_isolation`, request
  context, command executor) assumes exactly one tenant per request;
  a cross-tenant surface needs its own identity realm, policy model and
  break-glass audit design, not a flag on tenant endpoints;
- tenant data (members, audit, billing) must never become visible to
  another tenant through an aggregation shortcut;
- the separate `apps/admin` shell remains a placeholder for that future
  operator surface and is untouched by this increment.

## API (`/v1/admin`)

All endpoints resolve the authenticated tenant context first; tenant
scope always comes from the context, never from query/body input.

### Reads — `admin.settings.read`

| Endpoint                 | Returns                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/admin/overview` | Organization profile, members + roles + invitations, plan/subscription summary, connections (channels/connectors) with health, AI operators (mode, kill switch, effective mode), automation counts, pending approvals count, stuck-items totals, recent audit (10). |
| `GET /v1/admin/health`   | Component health panel (below).                                                                                                                                                                                                                                     |
| `GET /v1/admin/audit`    | Filterable audit log; also requires `audit.read`.                                                                                                                                                                                                                   |

Overview rules:

- Counts are exact (`count(*)` grouped by status); lists are capped
  (members 100, invitations 50, connections 100) with a `truncated`
  flag. Aggregation reads run in one tenant transaction under RLS.
- Each section additionally respects its own read permission
  (`organization.read`, `organization.members.read`, `billing.read`,
  `integrations.read`, `ai.operators.read`,
  `automation.workflows.read`, `policy.approvals.read`, `audit.read`).
  A missing permission withholds the section (`null`) and names it in
  `withheld` — data is never leaked to fill the page.
- Billing summary comes from `BillingService.overview` (implicit-trial
  logic stays with billing); stuck-items totals come from
  `OperationsService.stuckItems` (same `admin.settings.read` gate as
  `GET /v1/operations/stuck-items`).
- Note on roles: the catalog gives the viewer template every `%.read`
  permission, so a viewer can read the overview/audit but cannot use
  any control (all controls need manage permissions). Tightening that
  is a catalog decision, not an admin-center shortcut.

### Audit viewer

`GET /v1/admin/audit?actorId=&actorType=&action=&from=&to=&limit=&offset=`
returns `{items, total, limit, offset}` (limit 1–100, offset bounded,
unknown parameters rejected). `action` is a prefix match (wildcards
escaped); `actorType` is one of `USER|AI|SYSTEM|SERVICE|INTEGRATION`;
date range must be valid and at most 366 days. Invalid filters are
400s, never silent clamps.

Entries carry a plain-word label (`plainAction`, e.g. "All automations
paused") plus the raw action. Before/after state is never selected.
Metadata is redacted before display: sensitive keys
(secret/token/password/credential/authorization/api-key/private/
session/cookie/signature/fingerprint/reference) and credential-shaped
values (Bearer tokens, `sk-…` keys, JWTs, `secret://` references) are
replaced with `[redacted]`, strings are bounded, depth/array/object
sizes are capped.

### Controls — `admin.settings.manage` + canonical permission

Every control delegates to the owning module's canonical command
(RBAC/OPA/approval/idempotency/audit/outbox). The admin controller
writes nothing itself. `Idempotency-Key` is required; HIGH actions
park for second-person approval (HTTP 202, replay with `x-approval-id`
after a decision — the web UI shows a plain waiting state and never
shows or asks for an approval ID).

| Endpoint                                                    | Canonical command                                               | Risk                 |
| ----------------------------------------------------------- | --------------------------------------------------------------- | -------------------- |
| `POST /v1/admin/members/:id/roles` `{roleIds}`              | `identity.organization.member.roles.update`                     | HIGH                 |
| `POST /v1/admin/members/:id/remove` `{reason?}`             | `identity.organization.member.status.update` (REMOVED)          | HIGH                 |
| `POST /v1/admin/invitations/:id/resend` `{expiresInHours?}` | `identity.organization.invitation.resend` (new, identity-owned) | HIGH                 |
| `POST /v1/admin/invitations/:id/revoke`                     | `identity.organization.invitation.revoke`                       | MEDIUM               |
| `POST /v1/admin/ai/kill-switch` `{on}`                      | `ai.operator.tenant_kill_switch.set`                            | MEDIUM on / HIGH off |
| `POST /v1/admin/connections/:id/disable`                    | `integrations.connection.disconnect`                            | HIGH                 |
| `POST /v1/admin/automations/pause-all`                      | `automation.automations.pause_all` (new, automation-owned)      | HIGH                 |

New canonical commands added by this increment:

- **Invitation resend** (`IdentityService.resendInvitation`): re-issues
  a PENDING/EXPIRED invitation with a fresh expiry (default 7 days).
  REVOKED/ACCEPTED are final; resending an expired invite that would
  collide with a newer pending invite for the same email is rejected.
  The platform sends no invitation email itself today (acceptance is
  bound to the verified Keycloak email), so resend extends validity —
  it does not claim a message was delivered.
- **Automation pause-all** (`AutomationsService.pauseAll`): one HIGH
  command disables every ENABLED automation in the tenant and audits
  the exact paused ids. There is deliberately **no global resume**:
  which automations were disabled before the pause is not recorded as
  a set, so re-enabling stays a per-automation choice. Running runs
  are not cancelled by pause-all.

### System health — honest states only

`GET /v1/admin/health` reports `ok | degraded | unknown` per component
plus an overall state. Only components the API can actually probe
report ok/degraded:

- **API** — ok (it served the request).
- **Database** — tenant-scoped query probe; failure is degraded.
- **Policy (OPA)** — `GET {OPA_URL}/health`, 1.5s timeout.
- **AI gateway** — `GET {AI_GATEWAY_URL}/health` when configured;
  unknown when not configured (operators fail closed); degraded and
  labelled when the fake provider is enabled.
- **Worker / NATS / Temporal** — `unknown`: no address is configured
  for the API and worker health is loopback-only by design. The tenant
  outbox signal (pending/failed/oldest pending) is shown as indirect
  evidence, labelled as such. Overall is `unknown` while any component
  is unknown — never a fabricated green.

## Web UI (`/admin`)

Plain cards/tables in the existing design system, EN + AR labels,
loading/empty/forbidden states, no approval-ID paste (shared
`ApprovalActionForm` waiting state). The nav item appears only when
the session holds `admin.settings.read` (layout checks `/v1/session`;
the API still enforces on every request). Control buttons render only
with `admin.settings.manage` + the canonical permission. Audit viewer
has action/actor/date filters and Older/Newer pagination.

## Tests

`apps/api/src/admin.service.test.ts` (11 tests): permission gating
before store access, overview aggregation fixture (exact counts,
truncation, operator effective modes, billing/stuck summaries),
section withholding, tenant-scope-from-context, audit filter
validation, metadata redaction, plain labels, health unknown/degraded
honesty, and HIGH-park wiring for pause-all + invitation resend.
`apps/web/app/admin/admin-format.test.ts`: health/status labels,
stuck total, metadata summary bounds.

## Remaining (not in this increment)

- Platform-operator multi-tenant view (separate identity/policy/audit
  design; `apps/admin` placeholder).
- Worker/NATS/Temporal health probing from the API (needs a configured,
  authenticated health route; today honestly `unknown`).
- Audit export (`audit.export` exists in the catalog; no export
  endpoint yet), saved filters, actor search by name/email.
- Member suspend/reactivate and role editing stay on Team/settings;
  admin center covers role change + remove only.
- Invitation email delivery (resend currently renews validity only).
- Global automation resume (intentionally absent — see above).
- Live DB/RLS and browser verification of the new endpoints/page
  (unit tests use a fake store; SQL follows existing tenant-transaction
  patterns).
