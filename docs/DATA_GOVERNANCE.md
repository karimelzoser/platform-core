# Data Governance (workstream 17, first increment)

Implemented: data-subject export and erasure, consent view/update,
tenant retention policies with floors and dry-run, an hourly purge
job, and a data inventory/classification registry with a test gate.
Migration `0061_data_governance.sql`; package `@platform/governance`;
API `apps/api/src/governance.{controller,service}.ts`; worker
`apps/worker/src/governance-retention-processor.ts`; UI `/governance`
(Platform nav, shown only with `governance.read`).

## Permissions and approval

| Action                                                  | Permission                              | Risk                           |
| ------------------------------------------------------- | --------------------------------------- | ------------------------------ |
| Inventory, retention list, dry-run counts, consent view | `governance.read` (owner/admin/manager) | read                           |
| Retention enable or shorten                             | `governance.manage` (owner/admin)       | HIGH — second-person approval  |
| Retention disable or lengthen                           | `governance.manage`                     | MEDIUM                         |
| Customer export create                                  | `crm.customers.export`                  | HIGH                           |
| Customer export download                                | `crm.customers.export`                  | MEDIUM, audited every download |
| Customer erasure                                        | `crm.customers.delete`                  | HIGH, irreversible             |
| Consent update (opt-out/unknown)                        | `crm.customers.write`                   | MEDIUM                         |

`governance.manage`, `crm.customers.export` and `crm.customers.delete`
are non-grantable to API keys (`NON_GRANTABLE_SCOPES`).

## Customer export

`POST /v1/governance/exports` (HIGH) generates a structured JSON
document (`platform.customer-export` v1) synchronously inside the
command transaction: profile, contact points, addresses, external
identities, consent, suppressions, conversations, messages, tickets
and comments, orders/lines/addresses/payments, campaign history,
audience memberships, custom-data relations, sales leads and returns.
Each section is bounded at 1,000 rows; capped sections are named in
`truncatedSections` instead of silently truncated. Secret-shaped
fields (secret/token/password/hash/salt/credential keys) are stripped
recursively before storage.

The document is stored only in `governance.export_jobs`, expires
after 7 days (payload nulled, status `expired`), and is downloaded
only through the authenticated API
(`POST /v1/governance/exports/:id/download`, audited, download count
recorded). There is no public or signed link. The command result,
audit record and outbox event carry counts only — never the payload.
The pre-existing staff CSV (`/v1/customers/export.csv`) is unchanged.

## Customer erasure

`POST /v1/governance/erasures` (HIGH) anonymises in place
(tombstone pattern, like knowledge deletion):

- profile name/company/language/timezone/metadata cleared, status
  archived, display name `Erased customer`;
- contact points, identity keys and external identities deleted;
- addresses overwritten; consent set to `OPTED_OUT` (source
  `erasure`) on every channel; suppression reasons cleared; audience
  memberships removed;
- conversation provider ids nulled; message bodies and ticket
  titles/comments replaced (dates and direction stay);
- orders keep amounts, status and dates for accounting;
  `customer_email`, order addresses, return notes and lead notes are
  cleared;
- custom-data values linked to the customer are deleted; ready
  exports for the customer are expired immediately.

The erasure record and audit are content-free (counts per area
only). One record per customer; repeating erasure returns the
existing record. Known residuals, by design: campaign recipient
snapshots are immutable evidence (migration 0048) and keep an opaque
`recipient_key` plus consent snapshot (no contact value); audit-log
entries about the customer keep resource ids (they are the evidence
that erasure happened); provider-side copies (WhatsApp/Shopify/etc.)
are outside this platform and need provider deletion requests.

## Consent

`GET /v1/governance/customers/:id/consent` shows channel, status,
source and capture time from `crm.communication_preferences`.
`POST` updates via canonical command with source and reason. Staff
can record `OPTED_OUT` or `UNKNOWN` only: `OPTED_IN` still comes
solely from signed provider evidence (migration 0022) and the
command refuses to forge it.

## Retention

Classes: `messages`, `audit`, `usage`, `operator_runs`,
`webhook_deliveries`, `exports`, `invoices`. No policy row (or
disabled) means keep forever — nothing is deleted by default.
Floors, enforced in `@platform/governance`, the API and a CHECK
constraint: audit 365d, usage 365d, invoices 2555d (7 years),
messages/operator runs/webhook deliveries 30d, exports 1d.

`POST /v1/governance/retention/dry-run` returns counts only — what
would be deleted today — and deletes nothing. The worker runs
`governance.purge_retention_batch(500)` hourly: a SECURITY DEFINER
function (the runtime role still cannot DELETE these tables) that
re-checks enabled policies and floors in SQL, deletes in bounded
`SKIP LOCKED` batches, records counts in `governance.purge_runs`,
and is idempotent. Guards inside purge: inbound webhook deliveries
that are consent evidence are never purged; pending outbound
deliveries are kept; only paid/void invoices purge (lines first);
messages still referenced by queued/sent recovery attempts are
skipped; export payloads expire at their TTL even without a policy.

## Inventory / classification

`packages/governance/src/classification.ts` maps every table created
by a migration (145 entries: 137 tenant-owned, 8 global catalogs
with explicit exemption reasons) to category
(`pii`/`financial`/`operational`/`content`), plain purpose and
retention class. The package test scans `migrations/*.sql` and
fails when a new table is unclassified or an entry goes stale — new
tables cannot ship unclassified. Exposed read-only in
`GET /v1/governance/overview` and the `/governance` inventory table.

## Remaining (honest)

- Legal hold (suspend purge/erasure for a tenant/customer) — not built.
- DPA/subprocessor register, regional residency controls — not built.
- Backup erasure propagation: erasure/purge do not rewrite backups;
  a restore could resurrect erased data until backup retention
  expires. Needs a restore-time replay of erasure records.
- Media files behind message attachments: rows purge with messages,
  object-storage bytes need the media lifecycle job.
- AI traces beyond `ai.operator_runs` (gateway-side logs) and raw
  provider payloads outside `integrations.webhook_deliveries`.
- Tenant suspension/deletion propagation and secret lifecycle
  rotation remain in workstream 17's later increments.
- SQL/RLS behaviour of migration 0061 and the purge function is
  owed to CI/live-DB evidence; unit tests use fixture stores.
