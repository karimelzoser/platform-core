import { randomUUID } from 'node:crypto';
import type {
  CommandExecutor,
  CommandResult,
  TenantRequestContext,
} from '@platform/command-execution';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import {
  DATA_CLASSIFICATION,
  ERASURE_PLAN,
  ERASED_LABEL,
  EXPORT_SECTION_LIMIT,
  EXPORT_TTL_DAYS,
  GovernanceError,
  RETENTION_CLASSES,
  buildCustomerExport,
  retentionChangeRisk,
  retentionCutoff,
  validateConsentUpdate,
  validateRetentionPolicy,
  type ConfigurableRetentionClass,
  type CustomerExportDocument,
  type ExportSection,
} from '@platform/governance';

/**
 * Data Governance (workstream 17, first increment).
 *
 * Reads (inventory, retention policies, consent, dry-run counts) need
 * governance.read. Writes are canonical commands:
 *  - retention enable/shorten: HIGH (governance.manage); disable or
 *    lengthen: MEDIUM. No policy = keep forever, no surprise deletion.
 *  - customer export: HIGH (crm.customers.export). The document is
 *    stored in governance.export_jobs, expires in EXPORT_TTL_DAYS,
 *    and is downloaded through the authenticated API only. The
 *    command result/audit/outbox carry counts only, never the payload.
 *  - customer erasure: HIGH (crm.customers.delete), irreversible,
 *    anonymises identity in place and keeps order/invoice amounts.
 *    Audit and the erasure record are content-free (counts only).
 *  - consent update: MEDIUM (crm.customers.write); staff record
 *    opt-outs, never opt-ins (provider evidence owns OPTED_IN).
 */

const GOVERNANCE_READ = 'governance.read';
const GOVERNANCE_MANAGE = 'governance.manage';
const CUSTOMER_EXPORT = 'crm.customers.export';
const CUSTOMER_DELETE = 'crm.customers.delete';
const CUSTOMER_WRITE = 'crm.customers.write';
const CUSTOMER_READ = 'crm.customers.read';

export interface RetentionPolicyRecord {
  dataClass: ConfigurableRetentionClass;
  enabled: boolean;
  retainDays: number | null;
  updatedAt: string | null;
}

export interface ExportJobRecord {
  id: string;
  customerId: string;
  status: 'ready' | 'expired';
  counts: Record<string, number>;
  truncatedSections: string[];
  expiresAt: string;
  downloadCount: number;
  createdAt: string;
}

export interface ErasureRecord {
  id: string;
  customerId: string;
  counts: Record<string, number>;
  createdAt: string;
}

export interface ConsentRecord {
  channel: string;
  status: string;
  source: string;
  capturedAt: string | null;
  reason: string | null;
}

/** Storage port so unit tests can fake persistence without a database. */
export interface GovernanceStore {
  listRetention(context: TenantRequestContext): Promise<RetentionPolicyRecord[]>;
  retentionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    dataClass: string,
  ): Promise<RetentionPolicyRecord | null>;
  upsertRetention(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    policy: RetentionPolicyRecord,
  ): Promise<void>;
  dryRunCount(
    context: TenantRequestContext,
    dataClass: ConfigurableRetentionClass,
    cutoff: Date,
  ): Promise<number>;
  customerExists(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<boolean>;
  gatherExportSections(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<Partial<Record<ExportSection, readonly unknown[]>>>;
  insertExport(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    job: ExportJobRecord,
    document: CustomerExportDocument,
  ): Promise<void>;
  listExports(context: TenantRequestContext): Promise<ExportJobRecord[]>;
  exportForDownload(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    exportId: string,
  ): Promise<{ job: ExportJobRecord; document: CustomerExportDocument } | null>;
  listErasures(context: TenantRequestContext): Promise<ErasureRecord[]>;
  erasureFor(context: TenantRequestContext, customerId: string): Promise<ErasureRecord | null>;
  eraseCustomer(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<Record<string, number>>;
  insertErasure(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    record: ErasureRecord,
  ): Promise<void>;
  listConsent(context: TenantRequestContext, customerId: string): Promise<ConsentRecord[]>;
  upsertConsent(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
    consent: { channel: string; status: string; source: string; reason: string | null },
  ): Promise<void>;
  recentPurges(
    context: TenantRequestContext,
  ): Promise<{ dataClass: string; deletedCount: number; createdAt: string }[]>;
}

export class GovernanceService {
  private readonly store: GovernanceStore;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    store?: GovernanceStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.store = store ?? new SqlGovernanceStore(database);
  }

  /* ------------------------------ reads ------------------------------ */

  public async overview(context: TenantRequestContext) {
    this.require(context, GOVERNANCE_READ);
    const [retention, exports, erasures, purges] = await Promise.all([
      this.store.listRetention(context),
      this.store.listExports(context),
      this.store.listErasures(context),
      this.store.recentPurges(context),
    ]);
    const byClass = new Map(retention.map((policy) => [policy.dataClass, policy]));
    return {
      inventory: DATA_CLASSIFICATION.map((entry) => ({ ...entry })),
      retention: RETENTION_CLASSES.map((policy) => {
        const current = byClass.get(policy.dataClass);
        return {
          dataClass: policy.dataClass,
          labelEn: policy.labelEn,
          labelAr: policy.labelAr,
          purgeDescriptionEn: policy.purgeDescriptionEn,
          purgeDescriptionAr: policy.purgeDescriptionAr,
          floorDays: policy.floorDays,
          enabled: current?.enabled ?? false,
          retainDays: current?.retainDays ?? null,
        };
      }),
      exports,
      erasures,
      purges,
      erasurePlan: ERASURE_PLAN.map((step) => ({ ...step })),
      exportTtlDays: EXPORT_TTL_DAYS,
    };
  }

  /** Counts only: what a policy would delete today. Deletes nothing. */
  public async dryRun(
    context: TenantRequestContext,
    input: { dataClass: string; retainDays: number },
  ) {
    this.require(context, GOVERNANCE_READ);
    const policy = validateRetentionPolicy({
      dataClass: input.dataClass,
      enabled: true,
      retainDays: input.retainDays,
    });
    const cutoff = retentionCutoff(this.now(), policy.retainDays ?? 0);
    const wouldDelete = await this.store.dryRunCount(context, policy.dataClass, cutoff);
    return {
      dataClass: policy.dataClass,
      retainDays: policy.retainDays,
      cutoffAt: cutoff.toISOString(),
      wouldDelete,
    };
  }

  public async consent(context: TenantRequestContext, customerId: string) {
    if (
      !context.permissions.includes(GOVERNANCE_READ) &&
      !context.permissions.includes(CUSTOMER_READ)
    )
      throw new GovernanceError(`${GOVERNANCE_READ} permission is required`);
    return { customerId, items: await this.store.listConsent(context, customerId) };
  }

  /* ----------------------------- commands ---------------------------- */

  /** HIGH to enable/shorten (destroys sooner); MEDIUM otherwise. */
  public async setRetention(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { dataClass: string; enabled: boolean; retainDays: number | null },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, GOVERNANCE_MANAGE);
    const policy = validateRetentionPolicy(input);
    const current = (await this.store.listRetention(context)).find(
      (entry) => entry.dataClass === policy.dataClass,
    );
    const risk = retentionChangeRisk(current ?? null, policy);
    return this.commands.execute(
      {
        action: 'governance.retention.set',
        permission: GOVERNANCE_MANAGE,
        risk,
        resource: () => ({ type: 'governance.retention_policy', id: policy.dataClass }),
        event: {
          type: 'governance.retention.updated',
          data: (_input, result) => ({ ...result }),
          dedupeKey: () => `governance.retention.updated:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          await this.store.upsertRetention(transaction, context, {
            dataClass: policy.dataClass,
            enabled: policy.enabled,
            retainDays: policy.retainDays,
            updatedAt: this.now().toISOString(),
          });
          return {
            dataClass: policy.dataClass,
            enabled: policy.enabled,
            retainDays: policy.retainDays,
          };
        },
      },
      {
        context,
        input: {
          dataClass: policy.dataClass,
          enabled: policy.enabled,
          retainDays: policy.retainDays,
        },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /** HIGH: parks for second-person approval. Payload never in result. */
  public async createExport(
    context: TenantRequestContext,
    idempotencyKey: string,
    customerId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, CUSTOMER_EXPORT);
    const exportId = randomUUID();
    return this.commands.execute(
      {
        action: 'governance.customer_export.create',
        permission: CUSTOMER_EXPORT,
        risk: 'HIGH',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'governance.export_job', id: exportId }),
        event: {
          type: 'governance.customer_export.created',
          data: (_input, result) => ({
            exportId: result.id,
            customerId: result.customerId,
            counts: result.counts,
            expiresAt: result.expiresAt,
          }),
          dedupeKey: () => `governance.customer_export.created:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          if (!(await this.store.customerExists(transaction, context, customerId)))
            throw new GovernanceError('Customer was not found in this organization');
          const sections = await this.store.gatherExportSections(transaction, context, customerId);
          const document = buildCustomerExport({
            customerId,
            generatedAt: this.now(),
            sections,
          });
          const job: ExportJobRecord = {
            id: exportId,
            customerId,
            status: 'ready',
            counts: { ...document.counts },
            truncatedSections: [...document.truncatedSections],
            expiresAt: new Date(
              this.now().getTime() + EXPORT_TTL_DAYS * 24 * 60 * 60 * 1000,
            ).toISOString(),
            downloadCount: 0,
            createdAt: this.now().toISOString(),
          };
          await this.store.insertExport(transaction, context, job, document);
          return { ...job };
        },
      },
      {
        context,
        input: { customerId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Authenticated download only. MEDIUM canonical command so every
   * download is audited; the document rides a closure to the HTTP
   * response and is never part of the stored command result.
   */
  public async downloadExport(
    context: TenantRequestContext,
    idempotencyKey: string,
    exportId: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, CUSTOMER_EXPORT);
    const captured: { document: CustomerExportDocument | null } = { document: null };
    const completed = await this.commands.execute(
      {
        action: 'governance.customer_export.download',
        permission: CUSTOMER_EXPORT,
        risk: 'MEDIUM',
        resource: () => ({ type: 'governance.export_job', id: exportId }),
        event: {
          type: 'governance.customer_export.downloaded',
          data: (_input, result) => ({
            exportId: result.id,
            customerId: result.customerId,
            downloadCount: result.downloadCount,
          }),
          dedupeKey: () => `governance.customer_export.downloaded:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const found = await this.store.exportForDownload(transaction, context, exportId);
          if (!found) throw new GovernanceError('Export was not found in this organization');
          if (found.job.status === 'expired' || new Date(found.job.expiresAt) <= this.now())
            throw new GovernanceError(
              'This export has expired. Create a new one if you still need it.',
            );
          captured.document = found.document;
          return { ...found.job };
        },
      },
      { context, input: { exportId }, idempotencyKey },
    );
    if (captured.document && !completed.replayed)
      return { ...completed, result: { ...completed.result, document: captured.document } };
    return {
      ...completed,
      result: {
        ...completed.result,
        document: null,
        documentNote:
          'This download was already recorded. Download again with a new request to get the file.',
      },
    };
  }

  /**
   * HIGH, irreversible. An already-erased customer returns the
   * existing content-free record without parking again.
   */
  public async eraseCustomer(
    context: TenantRequestContext,
    idempotencyKey: string,
    customerId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, CUSTOMER_DELETE);
    const existing = await this.store.erasureFor(context, customerId);
    if (existing)
      return {
        result: { ...existing, alreadyErased: true },
        status: 200,
        replayed: true,
      } as CommandResult<Record<string, unknown>>;
    const erasureId = randomUUID();
    return this.commands.execute(
      {
        action: 'governance.customer.erase',
        permission: CUSTOMER_DELETE,
        risk: 'HIGH',
        resource: () => ({ type: 'crm.customer', id: customerId }),
        event: {
          type: 'governance.customer.erased',
          data: (_input, result) => ({
            erasureId: result.id,
            customerId: result.customerId,
            counts: result.counts,
          }),
          dedupeKey: () => `governance.customer.erased:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          if (!(await this.store.customerExists(transaction, context, customerId)))
            throw new GovernanceError('Customer was not found in this organization');
          const counts = await this.store.eraseCustomer(transaction, context, customerId);
          const record: ErasureRecord = {
            id: erasureId,
            customerId,
            counts,
            createdAt: this.now().toISOString(),
          };
          await this.store.insertErasure(transaction, context, record);
          return { ...record, alreadyErased: false };
        },
      },
      {
        context,
        input: { customerId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /** MEDIUM: staff record opt-out/unknown with a source, never opt-in. */
  public async updateConsent(
    context: TenantRequestContext,
    idempotencyKey: string,
    customerId: string,
    input: { channel: string; status: string; source: string; reason?: string | null },
  ): Promise<CommandResult<Record<string, unknown>>> {
    this.require(context, CUSTOMER_WRITE);
    const consent = validateConsentUpdate(input);
    return this.commands.execute(
      {
        action: 'governance.consent.update',
        permission: CUSTOMER_WRITE,
        risk: 'MEDIUM',
        resource: () => ({ type: 'crm.customer', id: customerId }),
        event: {
          type: 'governance.consent.updated',
          data: (_input, result) => ({ ...result }),
          dedupeKey: () => `governance.consent.updated:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          if (!(await this.store.customerExists(transaction, context, customerId)))
            throw new GovernanceError('Customer was not found in this organization');
          await this.store.upsertConsent(transaction, context, customerId, consent);
          return { customerId, ...consent };
        },
      },
      {
        context,
        input: { customerId, ...consent },
        idempotencyKey,
      },
    );
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new GovernanceError(`${permission} permission is required`);
  }
}

/* --------------------------- SQL store --------------------------- */

interface RetentionRow {
  data_class: ConfigurableRetentionClass;
  enabled: boolean;
  retain_days: number | null;
  updated_at: Date | string | null;
}
interface ExportRow {
  id: string;
  customer_id: string;
  status: 'ready' | 'expired';
  counts: Record<string, number>;
  truncated_sections: string[];
  expires_at: Date | string;
  download_count: number;
  created_at: Date | string;
  payload?: CustomerExportDocument | null;
}
interface ErasureRow {
  id: string;
  customer_id: string;
  counts: Record<string, number>;
  created_at: Date | string;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

class SqlGovernanceStore implements GovernanceStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async listRetention(context: TenantRequestContext): Promise<RetentionPolicyRecord[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<RetentionRow>`
        select data_class, enabled, retain_days, updated_at
        from governance.retention_policies
        where tenant_id = ${context.tenantId}::uuid
        order by data_class`.execute(transaction);
      return result.rows.map((row) => ({
        dataClass: row.data_class,
        enabled: row.enabled,
        retainDays: row.retain_days,
        updatedAt: iso(row.updated_at),
      }));
    });
  }

  public async retentionIn(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    dataClass: string,
  ): Promise<RetentionPolicyRecord | null> {
    const result = await sql<RetentionRow>`
      select data_class, enabled, retain_days, updated_at
      from governance.retention_policies
      where tenant_id = ${context.tenantId}::uuid and data_class = ${dataClass}`.execute(
      transaction,
    );
    const row = result.rows[0];
    return row
      ? {
          dataClass: row.data_class,
          enabled: row.enabled,
          retainDays: row.retain_days,
          updatedAt: iso(row.updated_at),
        }
      : null;
  }

  public async upsertRetention(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    policy: RetentionPolicyRecord,
  ): Promise<void> {
    await sql`
      insert into governance.retention_policies
        (tenant_id, data_class, enabled, retain_days, updated_by_user_id)
      values (${context.tenantId}::uuid, ${policy.dataClass}, ${policy.enabled},
              ${policy.retainDays}, ${context.actorId}::uuid)
      on conflict (tenant_id, data_class) do update set
        enabled = excluded.enabled,
        retain_days = excluded.retain_days,
        updated_by_user_id = excluded.updated_by_user_id`.execute(transaction);
  }

  /** Mirrors the purge function's candidate predicates, counts only. */
  public async dryRunCount(
    context: TenantRequestContext,
    dataClass: ConfigurableRetentionClass,
    cutoff: Date,
  ): Promise<number> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const tenant = context.tenantId;
      const at = cutoff.toISOString();
      const query = {
        messages: sql<{ n: number }>`select count(*)::int as n from messaging.messages
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz`,
        audit: sql<{ n: number }>`select count(*)::int as n from platform.audit_log
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz`,
        usage: sql<{ n: number }>`select count(*)::int as n from platform.usage_records
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz`,
        operator_runs: sql<{ n: number }>`select count(*)::int as n from ai.operator_runs
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz`,
        webhook_deliveries: sql<{ n: number }>`select (
            (select count(*) from integrations.webhook_deliveries d
              where d.tenant_id = ${tenant}::uuid and d.received_at < ${at}::timestamptz
                and not exists (select 1 from crm.communication_consent_evidence e
                  where e.webhook_delivery_id = d.id))
            + (select count(*) from developer.webhook_deliveries d
              where d.tenant_id = ${tenant}::uuid and d.created_at < ${at}::timestamptz
                and d.status <> 'pending')
          )::int as n`,
        exports: sql<{ n: number }>`select count(*)::int as n from governance.export_jobs
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz`,
        invoices: sql<{ n: number }>`select count(*)::int as n from billing.invoices
          where tenant_id = ${tenant}::uuid and created_at < ${at}::timestamptz
            and status in ('paid', 'void')`,
      }[dataClass];
      const result = await query.execute(transaction);
      return result.rows[0]?.n ?? 0;
    });
  }

  public async customerExists(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<boolean> {
    const result = await sql<{ id: string }>`
      select id from crm.customers
      where tenant_id = ${context.tenantId}::uuid and id = ${customerId}::uuid`.execute(
      transaction,
    );
    return result.rows.length > 0;
  }

  public async gatherExportSections(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<Partial<Record<ExportSection, readonly unknown[]>>> {
    const tenant = context.tenantId;
    const limit = EXPORT_SECTION_LIMIT + 1;
    const section = async (
      query: ReturnType<typeof sql<Record<string, unknown>>>,
    ): Promise<readonly unknown[]> => (await query.execute(transaction)).rows;
    return {
      profile: await section(sql`
        select id, display_name, first_name, last_name, company_name, status,
               preferred_language, timezone, source, metadata, created_at, updated_at
        from crm.customers
        where tenant_id = ${tenant}::uuid and id = ${customerId}::uuid`),
      contactPoints: await section(sql`
        select id, channel, value_original, normalized_value, label, is_primary,
               is_verified, status, source, verified_at, created_at
        from crm.contact_points
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      addresses: await section(sql`
        select id, label, recipient_name, phone, line1, line2, city, district,
               state_region, postal_code, country_code, is_default_shipping,
               is_default_billing, status, source, created_at
        from crm.addresses
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      externalIdentities: await section(sql`
        select id, provider, account_ref, external_id, state, first_seen_at, last_seen_at
        from crm.external_identities
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      consent: await section(sql`
        select channel, status, source, captured_at, suppressed_until, reason, updated_at
        from crm.communication_preferences
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by channel limit ${limit}`),
      suppressions: await section(sql`
        select id, channel, reason, source, expires_at, lifted_at, created_at
        from campaigns.suppressions
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      conversations: await section(sql`
        select id, channel, provider_conversation_id, status, mode, last_message_at, created_at
        from messaging.conversations
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      messages: await section(sql`
        select m.id, m.conversation_id, m.direction, m.sender_type, m.body,
               m.delivery_status, m.sent_at, m.created_at
        from messaging.messages m
        join messaging.conversations c
          on c.tenant_id = m.tenant_id and c.id = m.conversation_id
        where m.tenant_id = ${tenant}::uuid and c.customer_id = ${customerId}::uuid
        order by m.created_at, m.id limit ${limit}`),
      tickets: await section(sql`
        select id, conversation_id, title, status, priority, resolved_at, created_at, updated_at
        from tickets.records
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      ticketComments: await section(sql`
        select tc.id, tc.ticket_id, tc.body, tc.visibility, tc.created_at
        from tickets.comments tc
        join tickets.records t on t.tenant_id = tc.tenant_id and t.id = tc.ticket_id
        where tc.tenant_id = ${tenant}::uuid and t.customer_id = ${customerId}::uuid
        order by tc.created_at, tc.id limit ${limit}`),
      orders: await section(sql`
        select id, store_id, order_number, status, financial_status, fulfillment_status,
               currency, subtotal_minor, discount_minor, tax_minor, shipping_minor,
               total_minor, source, customer_email, placed_at, cancelled_at, closed_at, created_at
        from commerce.orders
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      orderLines: await section(sql`
        select l.id, l.order_id, l.sku, l.title, l.quantity, l.unit_price_minor,
               l.discount_minor, l.tax_minor, l.total_minor, l.created_at
        from commerce.order_lines l
        join commerce.orders o on o.tenant_id = l.tenant_id and o.id = l.order_id
        where l.tenant_id = ${tenant}::uuid and o.customer_id = ${customerId}::uuid
        order by l.created_at, l.id limit ${limit}`),
      orderAddresses: await section(sql`
        select a.id, a.order_id, a.kind, a.name, a.company, a.line1, a.line2, a.city,
               a.region, a.postal_code, a.country_code, a.phone, a.created_at
        from commerce.order_addresses a
        join commerce.orders o on o.tenant_id = a.tenant_id and o.id = a.order_id
        where a.tenant_id = ${tenant}::uuid and o.customer_id = ${customerId}::uuid
        order by a.created_at, a.id limit ${limit}`),
      payments: await section(sql`
        select p.id, p.order_id, p.kind, p.status, p.amount_minor, p.currency,
               p.payment_method_type, p.processed_at, p.created_at
        from commerce.payments p
        join commerce.orders o on o.tenant_id = p.tenant_id and o.id = p.order_id
        where p.tenant_id = ${tenant}::uuid and o.customer_id = ${customerId}::uuid
        order by p.created_at, p.id limit ${limit}`),
      campaignHistory: await section(sql`
        select r.id, r.campaign_id, r.channel, r.consent_status_snapshot, r.status,
               r.suppression_code, r.sent_at, r.delivered_at, r.read_at, r.failed_at, r.created_at
        from campaigns.recipients r
        where r.tenant_id = ${tenant}::uuid and r.customer_id = ${customerId}::uuid
        order by r.created_at, r.id limit ${limit}`),
      audienceMemberships: await section(sql`
        select audience_id, source, created_at
        from campaigns.audience_members
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at limit ${limit}`),
      customDataRelations: await section(sql`
        select v.record_id, v.object_type_id, ot.name as object_type, f.label as field,
               v.value_text, v.value_number, v.value_boolean, v.value_date,
               v.value_conversation_id, v.value_order_id, v.value_ticket_id, v.updated_at
        from custom_data.record_values v
        join custom_data.object_types ot
          on ot.tenant_id = v.tenant_id and ot.id = v.object_type_id
        join custom_data.fields f on f.tenant_id = v.tenant_id and f.id = v.field_id
        where v.tenant_id = ${tenant}::uuid and v.value_customer_id = ${customerId}::uuid
        order by v.updated_at, v.record_id limit ${limit}`),
      salesLeads: await section(sql`
        select id, source, status, score, qualification_grade, qualified_at, converted_at, created_at
        from sales.leads
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
      returns: await section(sql`
        select id, order_id, kind, status, reason_code, customer_note, requested_at,
               approved_at, received_at, resolved_at, cancelled_at, created_at
        from returns.requests
        where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        order by created_at, id limit ${limit}`),
    };
  }

  public async insertExport(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    job: ExportJobRecord,
    document: CustomerExportDocument,
  ): Promise<void> {
    await sql`
      insert into governance.export_jobs
        (id, tenant_id, customer_id, status, payload, counts, truncated_sections,
         expires_at, created_by_user_id)
      values (${job.id}::uuid, ${context.tenantId}::uuid, ${job.customerId}::uuid,
              'ready', ${JSON.stringify(document)}::jsonb,
              ${JSON.stringify(job.counts)}::jsonb, ${job.truncatedSections}::text[],
              ${job.expiresAt}::timestamptz, ${context.actorId}::uuid)`.execute(transaction);
  }

  public async listExports(context: TenantRequestContext): Promise<ExportJobRecord[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<ExportRow>`
        select id, customer_id, status, counts, truncated_sections, expires_at,
               download_count, created_at
        from governance.export_jobs
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc limit 50`.execute(transaction);
      return result.rows.map(exportFromRow);
    });
  }

  public async exportForDownload(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    exportId: string,
  ): Promise<{ job: ExportJobRecord; document: CustomerExportDocument } | null> {
    const result = await sql<ExportRow>`
      update governance.export_jobs
      set download_count = download_count + 1, last_downloaded_at = now()
      where tenant_id = ${context.tenantId}::uuid and id = ${exportId}::uuid
        and status = 'ready'
      returning id, customer_id, status, counts, truncated_sections, expires_at,
                download_count, created_at, payload`.execute(transaction);
    const row = result.rows[0];
    if (row?.payload) return { job: exportFromRow(row), document: row.payload };
    // Expired or missing: report which, without touching the payload.
    const existing = await sql<ExportRow>`
      select id, customer_id, status, counts, truncated_sections, expires_at,
             download_count, created_at
      from governance.export_jobs
      where tenant_id = ${context.tenantId}::uuid and id = ${exportId}::uuid`.execute(transaction);
    const found = existing.rows[0];
    return found
      ? { job: exportFromRow(found), document: null as unknown as CustomerExportDocument }
      : null;
  }

  public async listErasures(context: TenantRequestContext): Promise<ErasureRecord[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<ErasureRow>`
        select id, customer_id, counts, created_at
        from governance.erasure_records
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc limit 50`.execute(transaction);
      return result.rows.map(erasureFromRow);
    });
  }

  public async erasureFor(
    context: TenantRequestContext,
    customerId: string,
  ): Promise<ErasureRecord | null> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<ErasureRow>`
        select id, customer_id, counts, created_at
        from governance.erasure_records
        where tenant_id = ${context.tenantId}::uuid and customer_id = ${customerId}::uuid`.execute(
        transaction,
      );
      const row = result.rows[0];
      return row ? erasureFromRow(row) : null;
    });
  }

  /**
   * Anonymise identity in place; keep amounts and dates. Contact
   * points / identity keys / external identities are deleted (the
   * runtime role holds those narrow DELETE grants from 0023);
   * everything else is overwritten with the erased label or null.
   * Campaign recipient snapshots are immutable evidence (0048) and
   * carry no contact value, only an opaque recipient key — they stay,
   * documented in docs/DATA_GOVERNANCE.md.
   */
  public async eraseCustomer(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
  ): Promise<Record<string, number>> {
    const tenant = context.tenantId;
    const run = async (query: ReturnType<typeof sql>): Promise<number> =>
      Number((await query.execute(transaction)).numAffectedRows ?? 0);
    const counts: Record<string, number> = {};
    counts.profile = await run(sql`
      update crm.customers set
        display_name = ${ERASED_LABEL}, first_name = null, last_name = null,
        company_name = null, preferred_language = null, timezone = null,
        metadata = '{}'::jsonb,
        status = case when status = 'MERGED' then status else 'ARCHIVED' end
      where tenant_id = ${tenant}::uuid and id = ${customerId}::uuid`);
    counts.contactPoints = await run(sql`
      delete from crm.contact_points
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.identityKeys = await run(sql`
      delete from crm.identity_keys
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.externalIdentities = await run(sql`
      delete from crm.external_identities
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.addresses = await run(sql`
      update crm.addresses set
        label = null, recipient_name = ${ERASED_LABEL}, phone = null,
        line1 = ${ERASED_LABEL}, line2 = null, city = null, district = null,
        state_region = null, postal_code = null, country_code = null,
        latitude = null, longitude = null, metadata = '{}'::jsonb, status = 'ARCHIVED'
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.consent = await run(sql`
      update crm.communication_preferences set
        status = 'OPTED_OUT', source = 'erasure', captured_at = now(),
        reason = null, metadata = '{}'::jsonb
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.suppressions = await run(sql`
      update campaigns.suppressions set reason = ${ERASED_LABEL}
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.audienceMemberships = await run(sql`
      delete from campaigns.audience_members
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.conversations = await run(sql`
      update messaging.conversations set provider_conversation_id = null
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.messages = await run(sql`
      update messaging.messages m set body = ${ERASED_LABEL}, provider_message_id = null
      from messaging.conversations c
      where c.tenant_id = m.tenant_id and c.id = m.conversation_id
        and m.tenant_id = ${tenant}::uuid and c.customer_id = ${customerId}::uuid`);
    counts.tickets = await run(sql`
      update tickets.records set title = ${ERASED_LABEL}
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.ticketComments = await run(sql`
      update tickets.comments tc set body = ${ERASED_LABEL}
      from tickets.records t
      where t.tenant_id = tc.tenant_id and t.id = tc.ticket_id
        and tc.tenant_id = ${tenant}::uuid and t.customer_id = ${customerId}::uuid`);
    // Orders: identity out, amounts/status/dates stay for accounting.
    counts.orders = await run(sql`
      update commerce.orders set customer_email = null, metadata = '{}'::jsonb
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.orderAddresses = await run(sql`
      update commerce.order_addresses a set
        name = ${ERASED_LABEL}, company = null, line1 = ${ERASED_LABEL},
        line2 = null, city = ${ERASED_LABEL}, region = null, postal_code = null,
        phone = null, metadata = '{}'::jsonb
      from commerce.orders o
      where o.tenant_id = a.tenant_id and o.id = a.order_id
        and a.tenant_id = ${tenant}::uuid and o.customer_id = ${customerId}::uuid`);
    counts.returns = await run(sql`
      update returns.requests set customer_note = null, internal_note = null,
        metadata = '{}'::jsonb
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.salesLeads = await run(sql`
      update sales.leads set qualification_notes = null, disqualification_reason = null
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid`);
    counts.customDataRelations = await run(sql`
      delete from custom_data.record_values
      where tenant_id = ${tenant}::uuid and value_customer_id = ${customerId}::uuid`);
    counts.exportsExpired = await run(sql`
      update governance.export_jobs set status = 'expired', payload = null
      where tenant_id = ${tenant}::uuid and customer_id = ${customerId}::uuid
        and status = 'ready'`);
    return counts;
  }

  public async insertErasure(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    record: ErasureRecord,
  ): Promise<void> {
    await sql`
      insert into governance.erasure_records
        (id, tenant_id, customer_id, status, counts, created_by_user_id)
      values (${record.id}::uuid, ${context.tenantId}::uuid,
              ${record.customerId}::uuid, 'completed',
              ${JSON.stringify(record.counts)}::jsonb, ${context.actorId}::uuid)`.execute(
      transaction,
    );
  }

  public async listConsent(
    context: TenantRequestContext,
    customerId: string,
  ): Promise<ConsentRecord[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        channel: string;
        status: string;
        source: string;
        captured_at: Date | string | null;
        reason: string | null;
      }>`
        select channel, status, source, captured_at, reason
        from crm.communication_preferences
        where tenant_id = ${context.tenantId}::uuid and customer_id = ${customerId}::uuid
        order by channel`.execute(transaction);
      return result.rows.map((row) => ({
        channel: row.channel,
        status: row.status,
        source: row.source,
        capturedAt: iso(row.captured_at),
        reason: row.reason,
      }));
    });
  }

  public async upsertConsent(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    customerId: string,
    consent: { channel: string; status: string; source: string; reason: string | null },
  ): Promise<void> {
    await sql`
      insert into crm.communication_preferences
        (tenant_id, customer_id, channel, status, source, captured_at, reason)
      values (${context.tenantId}::uuid, ${customerId}::uuid, ${consent.channel},
              ${consent.status}, ${consent.source}, now(), ${consent.reason})
      on conflict (tenant_id, customer_id, channel) do update set
        status = excluded.status, source = excluded.source,
        captured_at = excluded.captured_at, reason = excluded.reason`.execute(transaction);
  }

  public async recentPurges(
    context: TenantRequestContext,
  ): Promise<{ dataClass: string; deletedCount: number; createdAt: string }[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        data_class: string;
        deleted_count: number;
        created_at: Date | string;
      }>`
        select data_class, deleted_count, created_at
        from governance.purge_runs
        where tenant_id = ${context.tenantId}::uuid
        order by created_at desc, id desc limit 20`.execute(transaction);
      return result.rows.map((row) => ({
        dataClass: row.data_class,
        deletedCount: row.deleted_count,
        createdAt: iso(row.created_at) ?? '',
      }));
    });
  }
}

function exportFromRow(row: ExportRow): ExportJobRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    status: row.status,
    counts: row.counts,
    truncatedSections: row.truncated_sections,
    expiresAt: iso(row.expires_at) ?? '',
    downloadCount: row.download_count,
    createdAt: iso(row.created_at) ?? '',
  };
}

function erasureFromRow(row: ErasureRow): ErasureRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    counts: row.counts,
    createdAt: iso(row.created_at) ?? '',
  };
}
