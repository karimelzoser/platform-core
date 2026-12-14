/**
 * Data Governance foundation (workstream 17, first increment) — pure
 * policy logic shared by the API and the worker.
 *
 * Three rules shape everything here:
 *  1. Nothing is deleted by default. A retention policy only purges
 *     when a tenant explicitly enables it, and never below the floor
 *     for its data class (audit/usage/invoices floors are legal and
 *     billing evidence, enforced again in SQL).
 *  2. A customer export is the tenant's copy of everything it holds
 *     about one customer, bounded per section, with secret-shaped
 *     fields stripped. It is downloaded through the authenticated API
 *     only and expires; there is no public link.
 *  3. Erasure anonymises identity in place (tombstone pattern, like
 *     knowledge deletion) and keeps the money: order/invoice amounts
 *     stay as aggregates without a person attached. It cannot be
 *     undone, so the API parks it for second-person approval.
 */

export class GovernanceError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'GovernanceError';
  }
}

export type DataCategory = 'pii' | 'financial' | 'operational' | 'content';

/**
 * Retention classes a tenant may configure. `keep` is not a policy:
 * it marks tables no retention policy may purge automatically.
 */
export type RetentionClass =
  | 'messages'
  | 'audit'
  | 'usage'
  | 'operator_runs'
  | 'webhook_deliveries'
  | 'exports'
  | 'invoices'
  | 'keep';

export type ConfigurableRetentionClass = Exclude<RetentionClass, 'keep'>;

export interface RetentionClassPolicy {
  readonly dataClass: ConfigurableRetentionClass;
  /** Plain label for the UI, English and Arabic. */
  readonly labelEn: string;
  readonly labelAr: string;
  /** What purging actually removes, in plain words. */
  readonly purgeDescriptionEn: string;
  readonly purgeDescriptionAr: string;
  /**
   * Minimum retain-days. A policy below the floor is refused in the
   * API, in this package and by a CHECK constraint in migration 0061.
   */
  readonly floorDays: number;
}

export const RETENTION_CLASSES: readonly RetentionClassPolicy[] = [
  {
    dataClass: 'messages',
    labelEn: 'Customer messages',
    labelAr: 'رسائل العملاء',
    purgeDescriptionEn: 'Deletes old message bodies and their attachments.',
    purgeDescriptionAr: 'يحذف نصوص الرسائل القديمة ومرفقاتها.',
    floorDays: 30,
  },
  {
    dataClass: 'audit',
    labelEn: 'Audit history',
    labelAr: 'سجل التدقيق',
    purgeDescriptionEn: 'Deletes old audit entries. Kept at least one year.',
    purgeDescriptionAr: 'يحذف سجلات التدقيق القديمة. تُحفظ سنة على الأقل.',
    floorDays: 365,
  },
  {
    dataClass: 'usage',
    labelEn: 'Usage records',
    labelAr: 'سجلات الاستخدام',
    purgeDescriptionEn: 'Deletes old usage/billing evidence. Kept at least one year.',
    purgeDescriptionAr: 'يحذف أدلة الاستخدام والفوترة القديمة. تُحفظ سنة على الأقل.',
    floorDays: 365,
  },
  {
    dataClass: 'operator_runs',
    labelEn: 'AI operator runs',
    labelAr: 'تشغيلات المشغّل الذكي',
    purgeDescriptionEn: 'Deletes old AI run traces and excerpts.',
    purgeDescriptionAr: 'يحذف آثار ومقتطفات تشغيلات الذكاء الاصطناعي القديمة.',
    floorDays: 30,
  },
  {
    dataClass: 'webhook_deliveries',
    labelEn: 'Webhook deliveries',
    labelAr: 'تسليمات الويب هوك',
    purgeDescriptionEn: 'Deletes old inbound and outbound webhook delivery logs.',
    purgeDescriptionAr: 'يحذف سجلات تسليم الويب هوك القديمة الواردة والصادرة.',
    floorDays: 30,
  },
  {
    dataClass: 'exports',
    labelEn: 'Customer data exports',
    labelAr: 'تصديرات بيانات العملاء',
    purgeDescriptionEn: 'Deletes generated export files. Exports also expire on their own.',
    purgeDescriptionAr: 'يحذف ملفات التصدير المُنشأة. التصديرات تنتهي صلاحيتها تلقائيًا أيضًا.',
    floorDays: 1,
  },
  {
    dataClass: 'invoices',
    labelEn: 'Invoices',
    labelAr: 'الفواتير',
    purgeDescriptionEn: 'Deletes invoices and their lines. Kept at least seven years.',
    purgeDescriptionAr: 'يحذف الفواتير وبنودها. تُحفظ سبع سنوات على الأقل.',
    floorDays: 2555,
  },
];

export function retentionClassPolicy(dataClass: string): RetentionClassPolicy | undefined {
  return RETENTION_CLASSES.find((policy) => policy.dataClass === dataClass);
}

export interface RetentionPolicyInput {
  readonly dataClass: ConfigurableRetentionClass;
  readonly enabled: boolean;
  /** Null means keep forever; only valid while disabled. */
  readonly retainDays: number | null;
}

export function validateRetentionPolicy(input: {
  dataClass: string;
  enabled: boolean;
  retainDays: number | null;
}): RetentionPolicyInput {
  const policy = retentionClassPolicy(input.dataClass);
  if (!policy) throw new GovernanceError(`Unknown retention class: ${input.dataClass}`);
  if (!input.enabled) {
    return { dataClass: policy.dataClass, enabled: false, retainDays: input.retainDays };
  }
  if (input.retainDays === null || !Number.isInteger(input.retainDays)) {
    throw new GovernanceError(
      `Set how many days to keep ${policy.labelEn.toLowerCase()} before turning this on.`,
    );
  }
  if (input.retainDays < policy.floorDays) {
    throw new GovernanceError(
      `${policy.labelEn} must be kept at least ${String(policy.floorDays)} days. ` +
        `Shorter than that is not allowed.`,
    );
  }
  if (input.retainDays > 36500) {
    throw new GovernanceError('Retain days is unreasonably large; use keep-forever instead.');
  }
  return { dataClass: policy.dataClass, enabled: true, retainDays: input.retainDays };
}

/**
 * Turning a purge on, or shortening how long data is kept, destroys
 * data sooner: HIGH, second-person approval. Turning it off or
 * keeping data longer is safe: MEDIUM.
 */
export function retentionChangeRisk(
  current: { enabled: boolean; retainDays: number | null } | null,
  next: RetentionPolicyInput,
): 'HIGH' | 'MEDIUM' {
  if (!next.enabled) return 'MEDIUM';
  if (!current?.enabled || current.retainDays === null) return 'HIGH';
  return (next.retainDays ?? 0) < current.retainDays ? 'HIGH' : 'MEDIUM';
}

export function retentionCutoff(now: Date, retainDays: number): Date {
  return new Date(now.getTime() - retainDays * 24 * 60 * 60 * 1000);
}

/** Exports are short-lived downloads, never permanent files. */
export const EXPORT_TTL_DAYS = 7;
/** Per-section row bound so one export stays a bounded document. */
export const EXPORT_SECTION_LIMIT = 1000;

export const EXPORT_SECTIONS = [
  'profile',
  'contactPoints',
  'addresses',
  'externalIdentities',
  'consent',
  'suppressions',
  'conversations',
  'messages',
  'tickets',
  'ticketComments',
  'orders',
  'orderLines',
  'orderAddresses',
  'payments',
  'campaignHistory',
  'audienceMemberships',
  'customDataRelations',
  'salesLeads',
  'returns',
] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];

const SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|key[_-]?hash|key[_-]?salt|salt|hash|credential|authorization)/iu;

/**
 * Strip secret-shaped fields from an export value, recursively. An
 * export is customer data, never platform credentials; if a future
 * section accidentally selects a hash or token column it must not
 * leave through this path.
 */
export function sanitizeExportValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeExportValue(item));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(key)) continue;
      result[key] = sanitizeExportValue(entry);
    }
    return result;
  }
  return value;
}

export interface CustomerExportDocument {
  readonly format: 'platform.customer-export';
  readonly version: 1;
  readonly generatedAt: string;
  readonly customerId: string;
  readonly sections: Readonly<Record<ExportSection, readonly unknown[]>>;
  readonly counts: Readonly<Record<ExportSection, number>>;
  /** Sections that hit the bound; the export says so instead of lying. */
  readonly truncatedSections: readonly ExportSection[];
}

export function buildCustomerExport(input: {
  customerId: string;
  generatedAt: Date;
  sections: Partial<Record<ExportSection, readonly unknown[]>>;
}): CustomerExportDocument {
  const sections = {} as Record<ExportSection, readonly unknown[]>;
  const counts = {} as Record<ExportSection, number>;
  const truncated: ExportSection[] = [];
  for (const section of EXPORT_SECTIONS) {
    const rows = input.sections[section] ?? [];
    if (rows.length > EXPORT_SECTION_LIMIT) truncated.push(section);
    const bounded = rows.slice(0, EXPORT_SECTION_LIMIT);
    sections[section] = bounded.map((row) => sanitizeExportValue(row));
    counts[section] = bounded.length;
  }
  return {
    format: 'platform.customer-export',
    version: 1,
    generatedAt: input.generatedAt.toISOString(),
    customerId: input.customerId,
    sections,
    counts,
    truncatedSections: truncated,
  };
}

/** Placeholder written over erased identity fields. */
export const ERASED_LABEL = 'Erased customer';

/**
 * What erasure does, per area, in plain words. The API returns this
 * with the erasure record and the UI shows it before anyone confirms.
 * Amounts stay; identity goes.
 */
export const ERASURE_PLAN: readonly {
  readonly area: string;
  readonly labelEn: string;
  readonly labelAr: string;
}[] = [
  {
    area: 'profile',
    labelEn: 'Name, company and profile details are removed.',
    labelAr: 'يُحذف الاسم والشركة وبيانات الملف الشخصي.',
  },
  {
    area: 'contactPoints',
    labelEn: 'Phone numbers, emails and social handles are removed.',
    labelAr: 'تُحذف أرقام الهاتف والبريد والحسابات الاجتماعية.',
  },
  {
    area: 'messages',
    labelEn: 'Message text is replaced; conversation dates stay.',
    labelAr: 'يُستبدل نص الرسائل وتبقى تواريخ المحادثات.',
  },
  {
    area: 'tickets',
    labelEn: 'Ticket titles and comments are replaced.',
    labelAr: 'تُستبدل عناوين التذاكر والتعليقات.',
  },
  {
    area: 'orders',
    labelEn: 'Order and invoice amounts stay for accounting, without the person.',
    labelAr: 'تبقى مبالغ الطلبات والفواتير للمحاسبة دون بيانات الشخص.',
  },
  {
    area: 'customData',
    labelEn: 'Custom-table values linked to this customer are cleared.',
    labelAr: 'تُمسح قيم الجداول المخصصة المرتبطة بهذا العميل.',
  },
  {
    area: 'consent',
    labelEn: 'Consent is set to opted out on every channel.',
    labelAr: 'يُضبط الاشتراك على إلغاء الاشتراك في كل القنوات.',
  },
];

export const CONSENT_CHANNELS = [
  'EMAIL',
  'SMS',
  'WHATSAPP',
  'MESSENGER',
  'INSTAGRAM',
  'PUSH',
] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];

/**
 * Staff may record an opt-out (or reset to unknown) through the
 * canonical command. Opted-in is never set by staff: only signed
 * provider evidence creates OPTED_IN (migration 0022), so this
 * command refuses it instead of forging consent.
 */
export function validateConsentUpdate(input: {
  channel: string;
  status: string;
  source: string;
  reason?: string | null;
}): {
  channel: ConsentChannel;
  status: 'OPTED_OUT' | 'UNKNOWN';
  source: string;
  reason: string | null;
} {
  if (!(CONSENT_CHANNELS as readonly string[]).includes(input.channel)) {
    throw new GovernanceError(`Unknown consent channel: ${input.channel}`);
  }
  if (input.status === 'OPTED_IN') {
    throw new GovernanceError(
      'Opted-in can only come from the customer through a provider. ' +
        'Staff can record an opt-out, not an opt-in.',
    );
  }
  if (input.status !== 'OPTED_OUT' && input.status !== 'UNKNOWN') {
    throw new GovernanceError(`Unknown consent status: ${input.status}`);
  }
  const source = input.source.trim();
  if (source.length < 1 || source.length > 120) {
    throw new GovernanceError('Say where this consent change came from (source).');
  }
  const reason = input.reason?.trim() ? input.reason.trim() : null;
  if (reason !== null && reason.length > 1000) {
    throw new GovernanceError('Consent reason is too long.');
  }
  return {
    channel: input.channel as ConsentChannel,
    status: input.status,
    source,
    reason,
  };
}
