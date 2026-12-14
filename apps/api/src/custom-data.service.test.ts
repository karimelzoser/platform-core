import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CustomDataError,
  uniqueKeyFor,
  type NormalizedField,
  type RelationTarget,
  type StoredField,
} from '@platform/custom-data';
import type {
  CommandDefinition,
  CommandExecutor,
  CommandRequest,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase, PlatformTransaction } from '@platform/database';
import {
  CustomDataService,
  type CustomDataStore,
  type CustomRecord,
  type ObjectTypeRecord,
  type PreparedValue,
} from './custom-data.service.js';

const TENANT_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TENANT_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CUSTOMER_A = 'aaaaaaaa-0000-0000-0000-0000000000aa';
const CUSTOMER_B = 'bbbbbbbb-0000-0000-0000-0000000000bb';
const KEY = 'custom-data-test-idempotency-key-1';

function context(tenantId: string, permissions: string[]): TenantRequestContext {
  return {
    tenantId,
    actorId: 'aaaaaaaa-0000-0000-0000-000000000999',
    subject: 'member-1',
    requestId: 'request-1',
    correlationId: 'correlation-1',
    actorType: 'USER',
    permissions,
  };
}

const READER = ['custom_data.tables.read'];
const WRITER = ['custom_data.tables.read', 'custom_data.tables.write'];
const MANAGER = [...WRITER, 'custom_data.schema.manage'];

interface StoredType {
  tenantId: string;
  record: ObjectTypeRecord;
  fields: StoredField[];
}

/** In-memory store mirroring tenant scoping, unique keys and soft delete. */
class FakeStore implements CustomDataStore {
  public types = new Map<string, StoredType>();
  public records = new Map<string, CustomRecord & { tenantId: string; deleted: boolean }>();
  public relations = new Map<string, Set<string>>([
    [TENANT_A, new Set([`customer:${CUSTOMER_A}`])],
    [TENANT_B, new Set([`customer:${CUSTOMER_B}`])],
  ]);
  private fieldSeq = 0;

  public listObjectTypes(ctx: TenantRequestContext) {
    return Promise.resolve(
      [...this.types.values()]
        .filter((entry) => entry.tenantId === ctx.tenantId)
        .map((entry) => this.withCounts(entry)),
    );
  }

  public schemaById(ctx: TenantRequestContext, objectTypeId: string) {
    const entry = this.types.get(objectTypeId);
    if (!entry || entry.tenantId !== ctx.tenantId) return Promise.resolve(null);
    return Promise.resolve({ objectType: this.withCounts(entry), fields: entry.fields });
  }

  public recordById(ctx: TenantRequestContext, objectTypeId: string, recordId: string) {
    const record = this.records.get(recordId);
    if (
      !record ||
      record.tenantId !== ctx.tenantId ||
      record.objectTypeId !== objectTypeId ||
      record.deleted
    )
      return Promise.resolve(null);
    return Promise.resolve(record);
  }

  public listRecords(
    ctx: TenantRequestContext,
    objectTypeId: string,
    filters: Parameters<CustomDataStore['listRecords']>[2],
    limit: number,
    offset: number,
  ) {
    const all = [...this.records.values()]
      .filter(
        (record) =>
          record.tenantId === ctx.tenantId &&
          record.objectTypeId === objectTypeId &&
          !record.deleted,
      )
      .filter((record) =>
        filters.every((filter) => record.values[filter.field.key] === filter.value),
      );
    return Promise.resolve({ items: all.slice(offset, offset + limit), total: all.length });
  }

  public relationExists(ctx: TenantRequestContext, target: RelationTarget, id: string) {
    return Promise.resolve(this.relations.get(ctx.tenantId)?.has(`${target}:${id}`) ?? false);
  }

  public createObjectType(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    input: Parameters<CustomDataStore['createObjectType']>[2],
  ) {
    if (
      [...this.types.values()].some(
        (entry) => entry.tenantId === ctx.tenantId && entry.record.key === input.key,
      )
    )
      return Promise.reject(
        new CustomDataError(
          'object_type_key_exists',
          `Object type key "${input.key}" already exists`,
        ),
      );
    const record: ObjectTypeRecord = {
      id: input.id,
      key: input.key,
      name: input.name,
      description: input.description,
      status: 'active',
      fieldCount: input.fields.length,
      recordCount: 0,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };
    this.types.set(input.id, {
      tenantId: ctx.tenantId,
      record,
      fields: input.fields.map((field, position) => this.storedField(field, position)),
    });
    return Promise.resolve(record);
  }

  public updateObjectType(
    _tx: PlatformTransaction,
    _ctx: TenantRequestContext,
    objectTypeId: string,
    input: Parameters<CustomDataStore['updateObjectType']>[3],
  ) {
    const entry = this.types.get(objectTypeId) as StoredType;
    entry.record = { ...entry.record, ...input };
    return Promise.resolve(this.withCounts(entry));
  }

  public addField(
    _tx: PlatformTransaction,
    _ctx: TenantRequestContext,
    objectTypeId: string,
    field: NormalizedField,
  ) {
    const entry = this.types.get(objectTypeId) as StoredType;
    const stored = this.storedField(field, entry.fields.length);
    entry.fields.push(stored);
    return Promise.resolve(stored);
  }

  public countActiveRecords(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    objectTypeId: string,
  ) {
    return Promise.resolve(
      [...this.records.values()].filter(
        (record) =>
          record.tenantId === ctx.tenantId &&
          record.objectTypeId === objectTypeId &&
          !record.deleted,
      ).length,
    );
  }

  public deprecateField(
    _tx: PlatformTransaction,
    _ctx: TenantRequestContext,
    objectTypeId: string,
    fieldId: string,
  ) {
    const entry = this.types.get(objectTypeId) as StoredType;
    entry.fields = entry.fields.map((field) =>
      field.id === fieldId ? { ...field, status: 'deprecated' as const } : field,
    );
    return Promise.resolve();
  }

  public createRecord(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    input: Parameters<CustomDataStore['createRecord']>[2],
  ) {
    this.assertUnique(ctx, input.objectTypeId, input.id, input.values);
    const record: CustomRecord & { tenantId: string; deleted: boolean } = {
      id: input.id,
      objectTypeId: input.objectTypeId,
      values: Object.fromEntries(
        input.values
          .filter((entry) => entry.value !== null)
          .map((entry) => [entry.field.key, entry.value]),
      ) as CustomRecord['values'],
      version: 1,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      tenantId: ctx.tenantId,
      deleted: false,
    };
    this.records.set(input.id, record);
    return Promise.resolve(record);
  }

  public updateRecord(
    _tx: PlatformTransaction,
    ctx: TenantRequestContext,
    objectTypeId: string,
    recordId: string,
    values: readonly PreparedValue[],
  ) {
    this.assertUnique(ctx, objectTypeId, recordId, values);
    const record = this.records.get(recordId) as CustomRecord & {
      tenantId: string;
      deleted: boolean;
    };
    for (const entry of values) {
      if (entry.value === null) {
        record.values = Object.fromEntries(
          Object.entries(record.values).filter(([key]) => key !== entry.field.key),
        );
      } else record.values[entry.field.key] = entry.value;
    }
    record.version += 1;
    return Promise.resolve(record);
  }

  public deleteRecord(
    _tx: PlatformTransaction,
    _ctx: TenantRequestContext,
    _typeId: string,
    recordId: string,
  ) {
    const record = this.records.get(recordId);
    if (record) {
      record.deleted = true;
      record.values = {};
    }
    return Promise.resolve();
  }

  private assertUnique(
    ctx: TenantRequestContext,
    objectTypeId: string,
    selfId: string,
    values: readonly PreparedValue[],
  ): void {
    for (const entry of values) {
      if (!entry.field.unique || entry.value === null) continue;
      const key = uniqueKeyFor(entry.field, entry.value);
      const clash = [...this.records.values()].some(
        (record) =>
          record.tenantId === ctx.tenantId &&
          record.objectTypeId === objectTypeId &&
          record.id !== selfId &&
          !record.deleted &&
          record.values[entry.field.key] !== undefined &&
          uniqueKeyFor(entry.field, record.values[entry.field.key] as never) === key,
      );
      if (clash)
        throw new CustomDataError(
          'unique_violation',
          `Field "${entry.field.key}" must be unique; another record already has this value`,
        );
    }
  }

  private storedField(field: NormalizedField, position: number): StoredField {
    this.fieldSeq += 1;
    return {
      ...field,
      id: `aaaaaaaa-0000-0000-0000-${String(this.fieldSeq).padStart(12, '0')}`,
      status: 'active',
      position,
    };
  }

  private withCounts(entry: StoredType): ObjectTypeRecord {
    return {
      ...entry.record,
      fieldCount: entry.fields.length,
      recordCount: [...this.records.values()].filter(
        (record) =>
          record.tenantId === entry.tenantId &&
          record.objectTypeId === entry.record.id &&
          !record.deleted,
      ).length,
    };
  }
}

interface Executed {
  action: string;
  permission: string;
  risk: string;
  eventType: string;
}

function harness() {
  const store = new FakeStore();
  const executed: Executed[] = [];
  const commands = {
    execute: async (
      definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>,
      request: CommandRequest<Record<string, unknown>>,
    ): Promise<CommandResult<Record<string, unknown>>> => {
      executed.push({
        action: definition.action,
        permission: definition.permission,
        risk: definition.risk,
        eventType: definition.event.type,
      });
      // Mirror the real executor: HIGH parks without an approval id.
      if (definition.risk === 'HIGH' && !request.approvalId) throw new Error('approval_required');
      const result = await definition.execute({} as PlatformTransaction);
      return { result, status: 200, replayed: false };
    },
  } as unknown as CommandExecutor;
  const service = new CustomDataService({} as PlatformDatabase, commands, store);
  return { service, store, executed };
}

async function createType(service: CustomDataService): Promise<string> {
  const outcome = await service.createObjectType(
    context(TENANT_A, MANAGER),
    KEY,
    {
      key: 'site_visit',
      name: 'Site visit',
      fields: [
        { key: 'code', label: 'Code', type: 'text', required: true, unique: true },
        {
          key: 'stage',
          label: 'Stage',
          type: 'select',
          options: ['new', 'done'],
          searchable: true,
        },
        { key: 'qty', label: 'Qty', type: 'number', searchable: true },
        { key: 'customer', label: 'Customer', type: 'relation', relationTarget: 'customer' },
      ],
    },
    'approval-1',
  );
  return outcome.result.id as string;
}

void describe('custom data schema commands', () => {
  void it('creates an object type through the HIGH schema.manage command (parks first)', async () => {
    const { service, executed } = harness();
    await assert.rejects(
      service.createObjectType(context(TENANT_A, MANAGER), KEY, {
        key: 'site_visit',
        name: 'Site visit',
        fields: [{ key: 'code', label: 'Code', type: 'text' }],
      }),
      /approval_required/,
    );
    const typeId = await createType(service);
    assert.ok(typeId);
    assert.deepEqual(executed.at(-1), {
      action: 'custom_data.object_type.create',
      permission: 'custom_data.schema.manage',
      risk: 'HIGH',
      eventType: 'custom_data.object_type.created',
    });
    const schema = await service.getSchema(context(TENANT_A, READER), typeId);
    assert.equal(schema.fields.length, 4);
    assert.equal(schema.fields[0]?.unique, true);
  });

  void it('rejects a duplicate object type key in the same tenant only', async () => {
    const { service } = harness();
    await createType(service);
    await assert.rejects(
      service.createObjectType(
        context(TENANT_A, MANAGER),
        KEY,
        {
          key: 'site_visit',
          name: 'Again',
          fields: [{ key: 'code', label: 'Code', type: 'text' }],
        },
        'approval-1',
      ),
      (error: unknown) =>
        error instanceof CustomDataError && error.code === 'object_type_key_exists',
    );
  });

  void it('adds and deprecates fields via HIGH commands; deprecated fields reject writes', async () => {
    const { service, executed } = harness();
    const typeId = await createType(service);
    const added = await service.addField(
      context(TENANT_A, MANAGER),
      KEY,
      typeId,
      { key: 'note', label: 'Note', type: 'text' },
      'approval-1',
    );
    assert.equal(executed.at(-1)?.action, 'custom_data.field.add');
    assert.equal(executed.at(-1)?.risk, 'HIGH');
    await service.deprecateField(
      context(TENANT_A, MANAGER),
      KEY,
      typeId,
      added.result.id as string,
      'approval-1',
    );
    assert.equal(executed.at(-1)?.eventType, 'custom_data.field.deprecated');
    await assert.rejects(
      service.createRecord(context(TENANT_A, WRITER), KEY, typeId, { code: 'V-1', note: 'x' }),
      /deprecated/,
    );
  });

  void it('rejects adding a required field once records exist (safe widening)', async () => {
    const { service } = harness();
    const typeId = await createType(service);
    await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, { code: 'V-1' });
    await assert.rejects(
      service.addField(
        context(TENANT_A, MANAGER),
        KEY,
        typeId,
        { key: 'extra', label: 'Extra', type: 'text', required: true },
        'approval-1',
      ),
      /already has records/,
    );
  });
});

void describe('custom data record commands', () => {
  void it('creates, filters, updates and deletes records through canonical commands', async () => {
    const { service, executed } = harness();
    const typeId = await createType(service);
    const created = await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, {
      code: 'V-1',
      stage: 'new',
      qty: 2,
      customer: CUSTOMER_A,
    });
    assert.deepEqual(executed.at(-1), {
      action: 'custom_data.record.create',
      permission: 'custom_data.tables.write',
      risk: 'MEDIUM',
      eventType: 'custom_data.record.created',
    });
    const recordId = created.result.id as string;
    await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, {
      code: 'V-2',
      stage: 'done',
    });

    const page = await service.listRecords(
      context(TENANT_A, READER),
      typeId,
      { 'filter.stage': 'new' },
      { limit: 25, offset: 0 },
    );
    assert.equal(page.total, 1);
    assert.equal(page.items[0]?.values.code, 'V-1');
    assert.equal(page.limit, 25);

    const updated = await service.updateRecord(context(TENANT_A, WRITER), KEY, typeId, recordId, {
      stage: 'done',
      qty: null,
    });
    assert.equal(executed.at(-1)?.action, 'custom_data.record.update');
    assert.equal((updated.result.values as Record<string, unknown>).stage, 'done');
    assert.equal(updated.result.version, 2);

    // Delete is HIGH: parks without approval, runs with it.
    await assert.rejects(
      service.deleteRecord(context(TENANT_A, WRITER), KEY, typeId, recordId),
      /approval_required/,
    );
    await service.deleteRecord(context(TENANT_A, WRITER), KEY, typeId, recordId, 'approval-1');
    assert.equal(executed.at(-1)?.risk, 'HIGH');
    await assert.rejects(
      service.getRecord(context(TENANT_A, READER), typeId, recordId),
      /not found/i,
    );
    // The unique value is freed after delete.
    const reused = await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, {
      code: 'V-1',
    });
    assert.ok(reused.result.id);
  });

  void it('enforces unique fields and rejects unknown fields', async () => {
    const { service } = harness();
    const typeId = await createType(service);
    await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, { code: 'V-1' });
    await assert.rejects(
      service.createRecord(context(TENANT_A, WRITER), KEY, typeId, { code: 'V-1' }),
      (error: unknown) => error instanceof CustomDataError && error.code === 'unique_violation',
    );
    await assert.rejects(
      service.createRecord(context(TENANT_A, WRITER), KEY, typeId, { code: 'V-2', nope: 1 }),
      /Unknown field/,
    );
    await assert.rejects(
      service.listRecords(
        context(TENANT_A, READER),
        typeId,
        { 'filter.nope': 'x' },
        { limit: 25, offset: 0 },
      ),
      /Unknown filter/,
    );
  });

  void it('requires read/write permissions', async () => {
    const { service } = harness();
    const typeId = await createType(service);
    await assert.rejects(service.listObjectTypes(context(TENANT_A, [])), /permission is required/);
    await assert.rejects(
      service.listRecords(context(TENANT_A, []), typeId, {}, { limit: 25, offset: 0 }),
      /permission is required/,
    );
  });
});

void describe('custom data tenant isolation (unit level)', () => {
  void it('another tenant cannot see, write to, or reference across the boundary', async () => {
    const { service } = harness();
    const typeId = await createType(service);
    const created = await service.createRecord(context(TENANT_A, WRITER), KEY, typeId, {
      code: 'V-1',
      customer: CUSTOMER_A,
    });
    const recordId = created.result.id as string;

    assert.deepEqual((await service.listObjectTypes(context(TENANT_B, READER))).objectTypes, []);
    await assert.rejects(service.getSchema(context(TENANT_B, READER), typeId), /not found/i);
    await assert.rejects(
      service.createRecord(context(TENANT_B, WRITER), KEY, typeId, { code: 'V-9' }),
      /not found/i,
    );
    await assert.rejects(
      service.getRecord(context(TENANT_B, READER), typeId, recordId),
      /not found/i,
    );
    // A relation to another tenant's customer does not exist for tenant A.
    await assert.rejects(
      service.createRecord(context(TENANT_A, WRITER), KEY, typeId, {
        code: 'V-2',
        customer: CUSTOMER_B,
      }),
      (error: unknown) => error instanceof CustomDataError && error.code === 'relation_not_found',
    );
  });
});
