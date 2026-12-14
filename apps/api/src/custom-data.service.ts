import { randomUUID } from 'node:crypto';
import {
  assertAddFieldAllowed,
  CustomDataError,
  normalizeField,
  normalizeObjectTypeInput,
  parseRecordFilters,
  uniqueKeyFor,
  validateRecordValues,
  type CustomValue,
  type FieldDefinitionInput,
  type NormalizedField,
  type RelationTarget,
  type RecordFilter,
  type StoredField,
} from '@platform/custom-data';
import {
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';

/**
 * Custom Data (workstream 12, first increment): tenant-defined object types
 * with typed fields and records.
 *
 * Every write is a canonical command (RBAC/OPA/idempotency/audit/outbox
 * through CommandExecutor):
 * - schema changes (create/update object type, add field, deprecate field)
 *   are custom_data.schema.manage / HIGH and park for second-person approval;
 * - record create/update are custom_data.tables.write / MEDIUM;
 * - record delete is custom_data.tables.write / HIGH (destructive, parks).
 * Reads require custom_data.tables.read.
 *
 * Values are validated against the declared schema in @platform/custom-data
 * (unknown/deprecated fields and wrong types are rejected) and stored as
 * typed value rows; relations are tenant-qualified foreign keys to core
 * entities, existence-checked here and enforced by the database. Events and
 * audit carry identifiers and changed field keys, never record values.
 */

export interface ObjectTypeRecord {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: 'active' | 'archived';
  fieldCount: number;
  recordCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CustomRecord {
  id: string;
  objectTypeId: string;
  values: Record<string, CustomValue>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ObjectTypeSchema {
  objectType: ObjectTypeRecord;
  fields: StoredField[];
}

/** One validated value ready for persistence (null clears the field). */
export interface PreparedValue {
  field: StoredField;
  value: CustomValue | null;
}

/** Storage port so unit tests can fake persistence without a database. */
export interface CustomDataStore {
  listObjectTypes(context: TenantRequestContext): Promise<ObjectTypeRecord[]>;
  schemaById(context: TenantRequestContext, objectTypeId: string): Promise<ObjectTypeSchema | null>;
  recordById(
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
  ): Promise<CustomRecord | null>;
  listRecords(
    context: TenantRequestContext,
    objectTypeId: string,
    filters: readonly RecordFilter[],
    limit: number,
    offset: number,
  ): Promise<{ items: CustomRecord[]; total: number }>;
  /** True only when the core entity exists in the caller's tenant. */
  relationExists(
    context: TenantRequestContext,
    target: RelationTarget,
    id: string,
  ): Promise<boolean>;
  createObjectType(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      id: string;
      key: string;
      name: string;
      description: string | null;
      fields: readonly NormalizedField[];
    },
  ): Promise<ObjectTypeRecord>;
  updateObjectType(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    input: { name: string; description: string | null; status: 'active' | 'archived' },
  ): Promise<ObjectTypeRecord>;
  addField(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    field: NormalizedField,
  ): Promise<StoredField>;
  countActiveRecords(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
  ): Promise<number>;
  deprecateField(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    fieldId: string,
  ): Promise<void>;
  createRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: { id: string; objectTypeId: string; values: readonly PreparedValue[] },
  ): Promise<CustomRecord>;
  updateRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
    values: readonly PreparedValue[],
  ): Promise<CustomRecord>;
  deleteRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
  ): Promise<void>;
}

const READ = 'custom_data.tables.read';
const WRITE = 'custom_data.tables.write';
const MANAGE = 'custom_data.schema.manage';

export class CustomDataService {
  private readonly store: CustomDataStore;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    store?: CustomDataStore,
  ) {
    this.store = store ?? new SqlCustomDataStore(database);
  }

  public async listObjectTypes(context: TenantRequestContext) {
    this.require(context, READ);
    return { objectTypes: await this.store.listObjectTypes(context) };
  }

  public async getSchema(context: TenantRequestContext, objectTypeId: string) {
    this.require(context, READ);
    return this.schemaOrThrow(context, objectTypeId);
  }

  public async createObjectType(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: {
      key: string;
      name: string;
      description?: string | undefined;
      fields: readonly FieldDefinitionInput[];
    },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const normalized = normalizeObjectTypeInput(input);
    const objectTypeId = randomUUID();
    return this.commands.execute(
      {
        action: 'custom_data.object_type.create',
        permission: MANAGE,
        risk: 'HIGH',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'custom_data.object_type', id: objectTypeId }),
        event: {
          type: 'custom_data.object_type.created',
          data: () => ({
            objectTypeId,
            key: normalized.key,
            fieldKeys: normalized.fields.map((field) => field.key),
          }),
          dedupeKey: () => `custom_data.object_type.created:${idempotencyKey.trim()}`,
        },
        execute: async (transaction) => {
          const objectType = await this.store.createObjectType(transaction, context, {
            id: objectTypeId,
            ...normalized,
          });
          return { ...objectType };
        },
      },
      {
        context,
        input: {
          key: normalized.key,
          name: normalized.name,
          description: normalized.description,
          fields: normalized.fields.map((field) => ({ ...field })),
        },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async updateObjectType(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    input: {
      name?: string | undefined;
      description?: string | null | undefined;
      status?: 'active' | 'archived' | undefined;
    },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const { objectType } = await this.schemaOrThrow(context, objectTypeId);
    const name = input.name === undefined ? objectType.name : input.name.trim();
    if (name.length < 1 || name.length > 160)
      throw new CustomDataError('invalid_input', 'Object type name must be 1-160 characters');
    const description =
      input.description === undefined ? objectType.description : input.description?.trim() || null;
    if (description && description.length > 1000)
      throw new CustomDataError(
        'invalid_input',
        'Object type description must be at most 1000 characters',
      );
    const status = input.status ?? objectType.status;
    return this.commands.execute(
      {
        action: 'custom_data.object_type.update',
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'custom_data.object_type', id: objectTypeId }),
        event: {
          type: 'custom_data.object_type.updated',
          data: () => ({ objectTypeId, key: objectType.key, status }),
          dedupeKey: () => `custom_data.object_type.updated:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({
            name: objectType.name,
            description: objectType.description,
            status: objectType.status,
          }),
          afterState: () => ({ name, description, status }),
        },
        execute: async (transaction) => {
          const updated = await this.store.updateObjectType(transaction, context, objectTypeId, {
            name,
            description,
            status,
          });
          return { ...updated };
        },
      },
      {
        context,
        input: { objectTypeId, name, description, status },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async addField(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    input: FieldDefinitionInput,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const schema = await this.schemaOrThrow(context, objectTypeId);
    this.assertWritable(schema.objectType);
    const field = normalizeField(input);
    assertAddFieldAllowed(schema.fields, field, schema.objectType.recordCount);
    return this.commands.execute(
      {
        action: 'custom_data.field.add',
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'custom_data.object_type', id: objectTypeId }),
        event: {
          type: 'custom_data.field.added',
          data: (_input, result) => ({
            objectTypeId,
            fieldId: result.id,
            fieldKey: field.key,
            fieldType: field.type,
          }),
          dedupeKey: () => `custom_data.field.added:${idempotencyKey.trim()}`,
        },
        execute: async (transaction) => {
          // Re-check inside the transaction: records may have arrived (or the
          // key may have been taken) between approval and replay.
          const recordCount = await this.store.countActiveRecords(
            transaction,
            context,
            objectTypeId,
          );
          if (field.required && recordCount > 0)
            throw new CustomDataError(
              'invalid_input',
              `Field "${field.key}" cannot be required: this object type already has records. Add it as optional.`,
            );
          const stored = await this.store.addField(transaction, context, objectTypeId, field);
          return { ...stored };
        },
      },
      {
        context,
        input: { objectTypeId, field: { ...field } },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async deprecateField(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    fieldId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const schema = await this.schemaOrThrow(context, objectTypeId);
    const field = schema.fields.find((candidate) => candidate.id === fieldId);
    if (!field) throw new CustomDataError('field_not_found', 'Field was not found');
    if (field.status === 'deprecated')
      throw new CustomDataError('invalid_input', `Field "${field.key}" is already deprecated`);
    return this.commands.execute(
      {
        action: 'custom_data.field.deprecate',
        permission: MANAGE,
        risk: 'HIGH',
        resource: () => ({ type: 'custom_data.field', id: fieldId }),
        event: {
          type: 'custom_data.field.deprecated',
          data: () => ({ objectTypeId, fieldId, fieldKey: field.key }),
          dedupeKey: () => `custom_data.field.deprecated:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({ fieldKey: field.key, status: field.status }),
          afterState: () => ({ fieldKey: field.key, status: 'deprecated' }),
        },
        execute: async (transaction) => {
          await this.store.deprecateField(transaction, context, objectTypeId, fieldId);
          return { objectTypeId, fieldId, fieldKey: field.key, status: 'deprecated' };
        },
      },
      {
        context,
        input: { objectTypeId, fieldId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async listRecords(
    context: TenantRequestContext,
    objectTypeId: string,
    query: Record<string, string>,
    pagination: { limit: number; offset: number },
  ) {
    this.require(context, READ);
    const schema = await this.schemaOrThrow(context, objectTypeId);
    const filters = parseRecordFilters(schema.fields, query);
    const { items, total } = await this.store.listRecords(
      context,
      objectTypeId,
      filters,
      pagination.limit,
      pagination.offset,
    );
    return { items, total, limit: pagination.limit, offset: pagination.offset };
  }

  public async getRecord(context: TenantRequestContext, objectTypeId: string, recordId: string) {
    this.require(context, READ);
    await this.schemaOrThrow(context, objectTypeId);
    const record = await this.store.recordById(context, objectTypeId, recordId);
    if (!record) throw new CustomDataError('record_not_found', 'Record was not found');
    return { record };
  }

  public async createRecord(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    values: Record<string, unknown>,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const schema = await this.schemaOrThrow(context, objectTypeId);
    this.assertWritable(schema.objectType);
    const prepared = await this.prepareValues(context, schema, values, false);
    const recordId = randomUUID();
    return this.commands.execute(
      {
        action: 'custom_data.record.create',
        permission: WRITE,
        risk: 'MEDIUM',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'custom_data.record', id: recordId }),
        event: {
          type: 'custom_data.record.created',
          data: () => ({
            objectTypeId,
            recordId,
            changedFields: prepared.map((entry) => entry.field.key),
          }),
          dedupeKey: () => `custom_data.record.created:${idempotencyKey.trim()}`,
        },
        execute: async (transaction) => {
          const record = await this.store.createRecord(transaction, context, {
            id: recordId,
            objectTypeId,
            values: prepared,
          });
          return { ...record };
        },
      },
      {
        context,
        input: { objectTypeId, values: fingerprintValues(prepared) },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async updateRecord(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    recordId: string,
    values: Record<string, unknown>,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const schema = await this.schemaOrThrow(context, objectTypeId);
    this.assertWritable(schema.objectType);
    const existing = await this.store.recordById(context, objectTypeId, recordId);
    if (!existing) throw new CustomDataError('record_not_found', 'Record was not found');
    if (Object.keys(values).length === 0)
      throw new CustomDataError('invalid_input', 'Provide at least one field to update');
    const prepared = await this.prepareValues(context, schema, values, true);
    return this.commands.execute(
      {
        action: 'custom_data.record.update',
        permission: WRITE,
        risk: 'MEDIUM',
        resource: () => ({ type: 'custom_data.record', id: recordId }),
        event: {
          type: 'custom_data.record.updated',
          data: () => ({
            objectTypeId,
            recordId,
            changedFields: prepared.map((entry) => entry.field.key),
          }),
          dedupeKey: () => `custom_data.record.updated:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({
            version: existing.version,
            changedFields: prepared.map((entry) => entry.field.key),
          }),
          afterState: (_input, result) => ({ version: result.version }),
        },
        execute: async (transaction) => {
          const record = await this.store.updateRecord(
            transaction,
            context,
            objectTypeId,
            recordId,
            prepared,
          );
          return { ...record };
        },
      },
      {
        context,
        input: { objectTypeId, recordId, values: fingerprintValues(prepared) },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async deleteRecord(
    context: TenantRequestContext,
    idempotencyKey: string,
    objectTypeId: string,
    recordId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    await this.schemaOrThrow(context, objectTypeId);
    const existing = await this.store.recordById(context, objectTypeId, recordId);
    if (!existing) throw new CustomDataError('record_not_found', 'Record was not found');
    return this.commands.execute(
      {
        action: 'custom_data.record.delete',
        permission: WRITE,
        risk: 'HIGH',
        resource: () => ({ type: 'custom_data.record', id: recordId }),
        event: {
          type: 'custom_data.record.deleted',
          data: () => ({ objectTypeId, recordId }),
          dedupeKey: () => `custom_data.record.deleted:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({
            version: existing.version,
            fieldKeys: Object.keys(existing.values),
          }),
          afterState: () => ({ status: 'deleted' }),
        },
        execute: async (transaction) => {
          await this.store.deleteRecord(transaction, context, objectTypeId, recordId);
          return { objectTypeId, recordId, status: 'deleted' };
        },
      },
      {
        context,
        input: { objectTypeId, recordId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  private async schemaOrThrow(
    context: TenantRequestContext,
    objectTypeId: string,
  ): Promise<ObjectTypeSchema> {
    const schema = await this.store.schemaById(context, objectTypeId);
    if (!schema) throw new CustomDataError('object_type_not_found', 'Object type was not found');
    return schema;
  }

  private assertWritable(objectType: ObjectTypeRecord): void {
    if (objectType.status === 'archived')
      throw new CustomDataError(
        'object_type_archived',
        `Object type "${objectType.key}" is archived and accepts no changes`,
      );
  }

  private async prepareValues(
    context: TenantRequestContext,
    schema: ObjectTypeSchema,
    values: Record<string, unknown>,
    partial: boolean,
  ): Promise<PreparedValue[]> {
    const normalized = validateRecordValues(schema.fields, values, { partial });
    const byKey = new Map(schema.fields.map((field) => [field.key, field]));
    const prepared: PreparedValue[] = [];
    for (const [key, value] of normalized) {
      const field = byKey.get(key) as StoredField;
      if (field.type === 'relation' && value !== null) {
        const target = field.relationTarget as RelationTarget;
        const exists = await this.store.relationExists(context, target, String(value));
        if (!exists)
          throw new CustomDataError(
            'relation_not_found',
            `Field "${key}" references a ${target} that does not exist in this organization`,
          );
      }
      prepared.push({ field, value });
    }
    return prepared;
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new CustomDataError('permission_denied', `${permission} permission is required`);
  }
}

function fingerprintValues(prepared: readonly PreparedValue[]): Record<string, unknown> {
  return Object.fromEntries(prepared.map((entry) => [entry.field.key, entry.value]));
}

/* ------------------------------------------------------------------ */
/* SQL store (tenant transaction + RLS on every operation)             */
/* ------------------------------------------------------------------ */

interface ObjectTypeRow {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: 'active' | 'archived';
  field_count: number;
  record_count: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FieldRow {
  id: string;
  key: string;
  label: string;
  field_type: StoredField['type'];
  required: boolean;
  is_unique: boolean;
  searchable: boolean;
  select_options: string[] | null;
  relation_target: RelationTarget | null;
  max_length: number | null;
  min_value: string | number | null;
  max_value: string | number | null;
  status: 'active' | 'deprecated';
  position: number;
}

interface RecordRow {
  id: string;
  object_type_id: string;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ValueRow {
  record_id: string;
  field_key: string;
  value_text: string | null;
  value_number: string | number | null;
  value_boolean: boolean | null;
  value_date: Date | string | null;
  value_customer_id: string | null;
  value_conversation_id: string | null;
  value_order_id: string | null;
  value_ticket_id: string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toObjectType(row: ObjectTypeRow): ObjectTypeRecord {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    status: row.status,
    fieldCount: Number(row.field_count),
    recordCount: Number(row.record_count),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toField(row: FieldRow): StoredField {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    type: row.field_type,
    required: row.required,
    unique: row.is_unique,
    searchable: row.searchable,
    options: row.select_options,
    relationTarget: row.relation_target,
    maxLength: row.max_length,
    min: row.min_value === null ? null : Number(row.min_value),
    max: row.max_value === null ? null : Number(row.max_value),
    status: row.status,
    position: row.position,
  };
}

function valueOf(row: ValueRow): CustomValue | null {
  if (row.value_text !== null) return row.value_text;
  if (row.value_number !== null) return Number(row.value_number);
  if (row.value_boolean !== null) return row.value_boolean;
  if (row.value_date !== null)
    return row.value_date instanceof Date
      ? row.value_date.toISOString().slice(0, 10)
      : String(row.value_date).slice(0, 10);
  return (
    row.value_customer_id ?? row.value_conversation_id ?? row.value_order_id ?? row.value_ticket_id
  );
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  );
}

/** Fixed allowlist: relation targets never reach SQL as caller input. */
function relationTable(target: RelationTarget): string {
  switch (target) {
    case 'customer':
      return 'crm.customers';
    case 'conversation':
      return 'messaging.conversations';
    case 'order':
      return 'commerce.orders';
    case 'ticket':
      return 'tickets.records';
  }
}

class SqlCustomDataStore implements CustomDataStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async listObjectTypes(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<ObjectTypeRow>`
        select object_type.*,
          (select count(*)::int from custom_data.fields field
            where field.tenant_id = object_type.tenant_id
              and field.object_type_id = object_type.id) as field_count,
          (select count(*)::int from custom_data.records record
            where record.tenant_id = object_type.tenant_id
              and record.object_type_id = object_type.id
              and record.status = 'active') as record_count
        from custom_data.object_types object_type
        order by object_type.name`.execute(transaction);
      return result.rows.map(toObjectType);
    });
  }

  public async schemaById(context: TenantRequestContext, objectTypeId: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const types = await sql<ObjectTypeRow>`
        select object_type.*,
          (select count(*)::int from custom_data.fields field
            where field.tenant_id = object_type.tenant_id
              and field.object_type_id = object_type.id) as field_count,
          (select count(*)::int from custom_data.records record
            where record.tenant_id = object_type.tenant_id
              and record.object_type_id = object_type.id
              and record.status = 'active') as record_count
        from custom_data.object_types object_type
        where object_type.id = ${objectTypeId}::uuid`.execute(transaction);
      const typeRow = types.rows[0];
      if (!typeRow) return null;
      const fields = await sql<FieldRow>`
        select * from custom_data.fields
        where object_type_id = ${objectTypeId}::uuid
        order by position, created_at`.execute(transaction);
      return { objectType: toObjectType(typeRow), fields: fields.rows.map(toField) };
    });
  }

  public async recordById(context: TenantRequestContext, objectTypeId: string, recordId: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const records = await sql<RecordRow>`
        select * from custom_data.records
        where id = ${recordId}::uuid
          and object_type_id = ${objectTypeId}::uuid
          and status = 'active'`.execute(transaction);
      const row = records.rows[0];
      if (!row) return null;
      const [record] = await this.attachValues(transaction, [row]);
      return record ?? null;
    });
  }

  public async listRecords(
    context: TenantRequestContext,
    objectTypeId: string,
    filters: readonly RecordFilter[],
    limit: number,
    offset: number,
  ) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const conditions = filters.map((filter) => this.filterCondition(filter));
      const where = sql`
        record.object_type_id = ${objectTypeId}::uuid and record.status = 'active'
        ${conditions.length ? sql`and ${sql.join(conditions, sql` and `)}` : sql``}`;
      const counted = await sql<{ total: number }>`
        select count(*)::int as total from custom_data.records record where ${where}`.execute(
        transaction,
      );
      const page = await sql<RecordRow>`
        select record.* from custom_data.records record
        where ${where}
        order by record.created_at desc, record.id desc
        limit ${limit} offset ${offset}`.execute(transaction);
      return {
        items: await this.attachValues(transaction, page.rows),
        total: Number(counted.rows[0]?.total ?? 0),
      };
    });
  }

  public async relationExists(context: TenantRequestContext, target: RelationTarget, id: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      // Table name comes from the fixed relationTable allowlist only.
      const result = await sql<{ exists: boolean }>`
        select exists (
          select 1 from ${sql.raw(relationTable(target))} where id = ${id}::uuid
        ) as exists`.execute(transaction);
      return result.rows[0]?.exists === true;
    });
  }

  public async createObjectType(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: Parameters<CustomDataStore['createObjectType']>[2],
  ): Promise<ObjectTypeRecord> {
    try {
      const result = await sql<ObjectTypeRow>`
        insert into custom_data.object_types (
          id, tenant_id, key, name, description, created_by_user_id
        ) values (
          ${input.id}::uuid, ${context.tenantId}::uuid, ${input.key}, ${input.name},
          ${input.description}, ${context.actorId}::uuid
        ) returning *, ${input.fields.length}::int as field_count, 0 as record_count`.execute(
        transaction,
      );
      const row = result.rows[0];
      if (!row) throw new CustomDataError('invalid_input', 'Object type could not be created');
      for (const [position, field] of input.fields.entries())
        await this.insertField(transaction, context, input.id, field, position);
      return toObjectType(row);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new CustomDataError(
          'object_type_key_exists',
          `Object type key "${input.key}" already exists`,
        );
      throw error;
    }
  }

  public async updateObjectType(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    input: Parameters<CustomDataStore['updateObjectType']>[3],
  ): Promise<ObjectTypeRecord> {
    void context;
    const result = await sql<ObjectTypeRow>`
      update custom_data.object_types
      set name = ${input.name}, description = ${input.description}, status = ${input.status}
      where id = ${objectTypeId}::uuid
      returning *,
        (select count(*)::int from custom_data.fields field
          where field.tenant_id = object_types.tenant_id
            and field.object_type_id = object_types.id) as field_count,
        (select count(*)::int from custom_data.records record
          where record.tenant_id = object_types.tenant_id
            and record.object_type_id = object_types.id
            and record.status = 'active') as record_count`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new CustomDataError('object_type_not_found', 'Object type was not found');
    return toObjectType(row);
  }

  public async addField(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    field: NormalizedField,
  ): Promise<StoredField> {
    try {
      const next = await sql<{ position: number }>`
        select coalesce(max(position) + 1, 0)::int as position
        from custom_data.fields where object_type_id = ${objectTypeId}::uuid`.execute(transaction);
      return await this.insertField(
        transaction,
        context,
        objectTypeId,
        field,
        Number(next.rows[0]?.position ?? 0),
      );
    } catch (error) {
      if (isUniqueViolation(error))
        throw new CustomDataError(
          'field_key_exists',
          `Field key "${field.key}" already exists on this object type`,
        );
      throw error;
    }
  }

  public async countActiveRecords(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
  ): Promise<number> {
    void context;
    const result = await sql<{ total: number }>`
      select count(*)::int as total from custom_data.records
      where object_type_id = ${objectTypeId}::uuid and status = 'active'`.execute(transaction);
    return Number(result.rows[0]?.total ?? 0);
  }

  public async deprecateField(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    fieldId: string,
  ): Promise<void> {
    void context;
    await sql`
      update custom_data.fields
      set status = 'deprecated', deprecated_at = now()
      where id = ${fieldId}::uuid
        and object_type_id = ${objectTypeId}::uuid
        and status = 'active'`.execute(transaction);
  }

  public async createRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: Parameters<CustomDataStore['createRecord']>[2],
  ): Promise<CustomRecord> {
    const result = await sql<RecordRow>`
      insert into custom_data.records (id, tenant_id, object_type_id, created_by_user_id)
      values (
        ${input.id}::uuid, ${context.tenantId}::uuid, ${input.objectTypeId}::uuid,
        ${context.actorId}::uuid
      ) returning *`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new CustomDataError('invalid_input', 'Record could not be created');
    await this.writeValues(transaction, context, input.objectTypeId, input.id, input.values);
    const [record] = await this.attachValues(transaction, [row]);
    if (!record) throw new CustomDataError('invalid_input', 'Record could not be created');
    return record;
  }

  public async updateRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
    values: readonly PreparedValue[],
  ): Promise<CustomRecord> {
    await this.writeValues(transaction, context, objectTypeId, recordId, values);
    const result = await sql<RecordRow>`
      update custom_data.records set version = version + 1
      where id = ${recordId}::uuid
        and object_type_id = ${objectTypeId}::uuid
        and status = 'active'
      returning *`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new CustomDataError('record_not_found', 'Record was not found');
    const [record] = await this.attachValues(transaction, [row]);
    if (!record) throw new CustomDataError('record_not_found', 'Record was not found');
    return record;
  }

  public async deleteRecord(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
  ): Promise<void> {
    void context;
    // Values go first so unique values are freed; the header stays as a
    // tombstone for audit. The runtime role cannot delete the header.
    await sql`
      delete from custom_data.record_values where record_id = ${recordId}::uuid`.execute(
      transaction,
    );
    await sql`
      update custom_data.records
      set status = 'deleted', deleted_at = now(), version = version + 1
      where id = ${recordId}::uuid
        and object_type_id = ${objectTypeId}::uuid
        and status = 'active'`.execute(transaction);
  }

  private async insertField(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    field: NormalizedField,
    position: number,
  ): Promise<StoredField> {
    const result = await sql<FieldRow>`
      insert into custom_data.fields (
        tenant_id, object_type_id, key, label, field_type, required, is_unique,
        searchable, select_options, relation_target, max_length, min_value,
        max_value, position
      ) values (
        ${context.tenantId}::uuid, ${objectTypeId}::uuid, ${field.key}, ${field.label},
        ${field.type}, ${field.required}, ${field.unique}, ${field.searchable},
        ${field.options ? JSON.stringify(field.options) : null}::jsonb,
        ${field.relationTarget}, ${field.maxLength}, ${field.min}, ${field.max}, ${position}
      ) returning *`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new CustomDataError('invalid_input', 'Field could not be created');
    return toField(row);
  }

  private async writeValues(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
    values: readonly PreparedValue[],
  ): Promise<void> {
    for (const { field, value } of values) {
      if (value === null) {
        await sql`
          delete from custom_data.record_values
          where record_id = ${recordId}::uuid and field_id = ${field.id}::uuid`.execute(
          transaction,
        );
        continue;
      }
      const columns = typedColumns(field, value);
      try {
        await sql`
          insert into custom_data.record_values (
            tenant_id, object_type_id, record_id, field_id, value_text,
            value_number, value_boolean, value_date, value_customer_id,
            value_conversation_id, value_order_id, value_ticket_id, unique_key
          ) values (
            ${context.tenantId}::uuid, ${objectTypeId}::uuid, ${recordId}::uuid,
            ${field.id}::uuid, ${columns.text}, ${columns.number}, ${columns.boolean},
            ${columns.date}::date, ${columns.customerId}::uuid,
            ${columns.conversationId}::uuid, ${columns.orderId}::uuid,
            ${columns.ticketId}::uuid,
            ${field.unique ? uniqueKeyFor(field, value) : null}
          )
          on conflict (tenant_id, record_id, field_id) do update set
            value_text = excluded.value_text,
            value_number = excluded.value_number,
            value_boolean = excluded.value_boolean,
            value_date = excluded.value_date,
            value_customer_id = excluded.value_customer_id,
            value_conversation_id = excluded.value_conversation_id,
            value_order_id = excluded.value_order_id,
            value_ticket_id = excluded.value_ticket_id,
            unique_key = excluded.unique_key`.execute(transaction);
      } catch (error) {
        if (isUniqueViolation(error))
          throw new CustomDataError(
            'unique_violation',
            `Field "${field.key}" must be unique; another record already has this value`,
          );
        throw error;
      }
    }
  }

  private async attachValues(
    transaction: PlatformTransaction,
    rows: readonly RecordRow[],
  ): Promise<CustomRecord[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const values = await sql<ValueRow>`
      select value.*, field.key as field_key
      from custom_data.record_values value
      join custom_data.fields field
        on field.tenant_id = value.tenant_id and field.id = value.field_id
      where value.record_id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      order by field.position`.execute(transaction);
    const byRecord = new Map<string, Record<string, CustomValue>>();
    for (const row of values.rows) {
      const value = valueOf(row);
      if (value === null) continue;
      const entry = byRecord.get(row.record_id) ?? {};
      entry[row.field_key] = value;
      byRecord.set(row.record_id, entry);
    }
    return rows.map((row) => ({
      id: row.id,
      objectTypeId: row.object_type_id,
      values: byRecord.get(row.id) ?? {},
      version: row.version,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }));
  }

  private filterCondition(filter: RecordFilter) {
    const { field, value } = filter;
    const base = sql`exists (
      select 1 from custom_data.record_values value
      where value.tenant_id = record.tenant_id
        and value.record_id = record.id
        and value.field_id = ${field.id}::uuid
        and `;
    switch (field.type) {
      case 'text':
      case 'select':
        return sql`${base}value.value_text = ${String(value)})`;
      case 'number':
        return sql`${base}value.value_number = ${Number(value)})`;
      case 'boolean':
        return sql`${base}value.value_boolean = ${Boolean(value)})`;
      case 'date':
        return sql`${base}value.value_date = ${String(value)}::date)`;
      case 'relation': {
        const column =
          field.relationTarget === 'customer'
            ? sql`value.value_customer_id`
            : field.relationTarget === 'conversation'
              ? sql`value.value_conversation_id`
              : field.relationTarget === 'order'
                ? sql`value.value_order_id`
                : sql`value.value_ticket_id`;
        return sql`${base}${column} = ${String(value)}::uuid)`;
      }
    }
  }
}

function typedColumns(field: StoredField, value: CustomValue) {
  const columns = {
    text: null as string | null,
    number: null as number | null,
    boolean: null as boolean | null,
    date: null as string | null,
    customerId: null as string | null,
    conversationId: null as string | null,
    orderId: null as string | null,
    ticketId: null as string | null,
  };
  switch (field.type) {
    case 'text':
    case 'select':
      columns.text = String(value);
      break;
    case 'number':
      columns.number = Number(value);
      break;
    case 'boolean':
      columns.boolean = Boolean(value);
      break;
    case 'date':
      columns.date = String(value);
      break;
    case 'relation':
      if (field.relationTarget === 'customer') columns.customerId = String(value);
      else if (field.relationTarget === 'conversation') columns.conversationId = String(value);
      else if (field.relationTarget === 'order') columns.orderId = String(value);
      else columns.ticketId = String(value);
      break;
  }
  return columns;
}
