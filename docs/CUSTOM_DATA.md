# Custom Data

Workstream 12 (queue item 12), first increment: typed tenant-defined object
types, fields and records. No arbitrary SQL, no free-form JSON blob: every
record value must match a declared, active field definition, in the
application (`@platform/custom-data`) and again in the database
(migration `0057_custom_data.sql`).

## Model

- **Object type** (`custom_data.object_types`): tenant-defined list with a
  per-tenant unique `key`, name, optional description, `active`/`archived`
  status. Archived types stay readable and reject all writes.
- **Field** (`custom_data.fields`): typed definition — `text` (optional
  `maxLength`), `number` (optional `min`/`max`), `boolean`, `date`
  (`YYYY-MM-DD`), `select` (2–100 declared `options`), `relation` (links to a
  core `customer`, `conversation`, `order` or `ticket`). Flags: `required`,
  `unique` (not for boolean), `searchable` (unique implies searchable).
  At most 50 fields per type. Keys are lowercase snake_case, never reserved
  names, and never reused — including after deprecation.
- **Record** (`custom_data.records` + `custom_data.record_values`): header
  with `version` and soft delete, plus one typed value row per set field
  (dedicated column per type). Relation values are tenant-qualified foreign
  keys to `crm.customers`, `messaging.conversations`, `commerce.orders` and
  `tickets.records`, so a cross-tenant reference cannot be stored; the API
  also existence-checks the target in the caller's tenant first.
- **Uniqueness**: a field declared `unique` stores a canonical `unique_key`
  beside the value; a partial unique index on
  `(tenant_id, object_type_id, field_id, unique_key)` is the database
  guarantee (text/select compare exactly after trimming, numbers by value).
  Lookup indexes cover every typed value column for filtering.
- **Schema evolution is additive only**: fields are added or deprecated,
  never dropped and never re-typed. Deprecated fields reject new values and
  filters; existing values stay on records until the record is deleted.
  Adding a `required` field to a type that already has records is rejected
  (it would silently invalidate them) — add it as optional.

## Commands, permissions, risk

All writes are canonical commands (RBAC/OPA, idempotency, audit,
transactional outbox) through `CommandExecutor`. Permissions already existed
in the 0002 catalog; migration 0057 backfills instantiated system roles.

| Action                           | Permission                  | Risk                 | Event                             |
| -------------------------------- | --------------------------- | -------------------- | --------------------------------- |
| `custom_data.object_type.create` | `custom_data.schema.manage` | HIGH (approval park) | `custom_data.object_type.created` |
| `custom_data.object_type.update` | `custom_data.schema.manage` | HIGH (approval park) | `custom_data.object_type.updated` |
| `custom_data.field.add`          | `custom_data.schema.manage` | HIGH (approval park) | `custom_data.field.added`         |
| `custom_data.field.deprecate`    | `custom_data.schema.manage` | HIGH (approval park) | `custom_data.field.deprecated`    |
| `custom_data.record.create`      | `custom_data.tables.write`  | MEDIUM               | `custom_data.record.created`      |
| `custom_data.record.update`      | `custom_data.tables.write`  | MEDIUM               | `custom_data.record.updated`      |
| `custom_data.record.delete`      | `custom_data.tables.write`  | HIGH (approval park) | `custom_data.record.deleted`      |

Reads require `custom_data.tables.read`. Events and audit carry identifiers
and changed field keys, never record values. Record delete soft-deletes the
header and removes its values, freeing unique values; the runtime role
cannot `DELETE` object types, fields or record headers.

## API (`/v1/custom-data`)

- `GET /object-types` — list with field/record counts.
- `POST /object-types` — `{key, name, description?, fields[]}` (HIGH, 202 park).
- `GET /object-types/:id` — schema: object type plus all fields.
- `PUT /object-types/:id` — rename / description / archive or unarchive (HIGH).
- `POST /object-types/:id/fields` — add one field (HIGH).
- `POST /object-types/:id/fields/:fieldId/deprecate` — retire a field (HIGH).
- `GET /object-types/:id/records?limit=&offset=&filter.<fieldKey>=<value>` —
  `{items, total, limit, offset}`. Filters only on declared active
  searchable/unique fields, coerced strictly per type; unknown query
  parameters, unknown/non-searchable fields and ill-typed values are 400.
- `POST /object-types/:id/records` — `{values: {fieldKey: value}}`.
- `GET /object-types/:id/records/:recordId`.
- `PATCH /object-types/:id/records/:recordId` — partial values; `null`
  clears an optional field.
- `DELETE /object-types/:id/records/:recordId` (HIGH, 202 park).

Unknown fields, deprecated fields, wrong types, undeclared select options,
missing required fields and dangling relations are 400; unique violations
and duplicate keys are 409; missing/cross-tenant resources are 404.

## UI

`/custom-data` ("Your lists", in the Platform nav group): pick a list,
create a list (name + first field), see its fields, add/retire fields, see
records in a table, add a record through a form generated from the schema,
delete a record. HIGH actions use the shared waiting-state form — one
click, plain "Waiting for approval", the same button finishes after a
second person approves; no approval identifier is shown or pasted. Field
types are labelled in plain English and Arabic. Record editing is API-only
in this increment.

## Tenant isolation

Every table carries `tenant_id`, tenant-qualified foreign keys/indexes and
FORCE RLS (`tenant_isolation` policy on `platform.current_tenant_id()`).
Unit tests cover the cross-tenant negatives at the service boundary (other
tenant cannot list, read, write, or reference across); live two-tenant RLS
proof is owed to CI with a real database, as with prior increments.

## Remaining (not in this increment)

- Import/export (CSV/JSON) of records and schemas.
- Automation triggers/actions and AI tool exposure for custom records
  (events are already emitted on the outbox for consumers to build on).
- Saved views, sorting, full-text search, per-object-type permissions.
- Field editing (label/options widening), object-type key rename, hard
  purge of deleted records (data-governance workstream).
- Usage metering for custom-data writes.
- Relation pickers in the UI (relation values are entered by id today) and
  record edit UI.
