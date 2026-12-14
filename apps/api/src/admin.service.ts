import { AI_OPERATORS, defaultTenantOperatorConfig } from '@platform/ai-tools/operators';
import type { TenantRequestContext } from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';

/**
 * Admin Control Center (workstream 16, first increment): tenant-scoped
 * operational visibility plus controls that delegate to the canonical
 * commands of the owning modules (identity, AI operators, integrations,
 * automations). This service owns no business state of its own and adds
 * no tables: the overview aggregates existing tenant rows inside one
 * tenant transaction (RLS is the isolation boundary), billing and
 * stuck-items summaries come from their owning services, and every
 * control is executed by the owning service's command path
 * (RBAC/OPA/approval/idempotency/audit/outbox). There is deliberately
 * no cross-tenant/platform-operator view here — see docs/ADMIN_CENTER.md.
 *
 * Permission model (existing catalog, migration 0002): reads require
 * admin.settings.read; each section additionally respects its own read
 * permission (billing.read, audit.read, ...) and is withheld, not
 * leaked, when that permission is missing. Controls require
 * admin.settings.manage plus the canonical command's own permission.
 */

export const ADMIN_READ_PERMISSION = 'admin.settings.read';
export const ADMIN_MANAGE_PERMISSION = 'admin.settings.manage';
export const AUDIT_READ_PERMISSION = 'audit.read';

export const ADMIN_MEMBERS_LIMIT = 100;
export const ADMIN_INVITATIONS_LIMIT = 50;
export const ADMIN_CONNECTIONS_LIMIT = 100;
export const ADMIN_RECENT_AUDIT_LIMIT = 10;

export class AdminError extends Error {
  public constructor(
    public readonly code: 'permission_denied' | 'invalid_filter' | 'organization_not_found',
    message: string,
  ) {
    super(message);
    this.name = 'AdminError';
  }
}

export function requireAdminPermission(context: TenantRequestContext, permission: string): void {
  if (!context.permissions.includes(permission)) {
    throw new AdminError('permission_denied', `${permission} permission is required`);
  }
}

function has(context: TenantRequestContext, permission: string): boolean {
  return context.permissions.includes(permission);
}

/* ------------------------------------------------------------------ */
/* Audit presentation: plain names + redaction                         */
/* ------------------------------------------------------------------ */

const PLAIN_ACTIONS: Readonly<Record<string, string>> = {
  'identity.organization.member.roles.update': 'Member roles changed',
  'identity.organization.member.status.update': 'Member status changed',
  'identity.organization.invitation.create': 'Invitation created',
  'identity.organization.invitation.resend': 'Invitation resent',
  'identity.organization.invitation.revoke': 'Invitation revoked',
  'ai.operator.tenant_kill_switch.set': 'AI kill switch changed for the whole organization',
  'ai.operator.kill_switch.set': 'AI operator kill switch changed',
  'ai.operator.configure': 'AI operator settings changed',
  'integrations.connection.disconnect': 'Connection disconnected',
  'integrations.connection.connect': 'Connection added',
  'automation.automations.pause_all': 'All automations paused',
  'billing.plan.change': 'Plan changed',
};

/** Plain-word label for an audit action; unknown actions are humanized, never hidden. */
export function plainActionLabel(action: string): string {
  const known = PLAIN_ACTIONS[action];
  if (known) return known;
  return action
    .split(/[._]/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

const SENSITIVE_KEY =
  /secret|token|password|passwd|credential|authorization|api[_-]?key|private|session|cookie|signature|fingerprint|reference/iu;
const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /bearer\s+\S+/iu,
  /\b(?:sk|pk|rk|whsec)[-_][A-Za-z0-9-_]{8,}/u,
  /eyJ[A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{10,}\.[A-Za-z0-9-_]{5,}/u,
  /secret:\/\/\S+/iu,
];

/**
 * Redact audit metadata before display. Audit rows should never contain
 * secrets (command inputs are fingerprinted by the owning modules), but
 * the viewer must not become the leak if one ever does: sensitive keys
 * and credential-shaped values are replaced, strings are bounded, and
 * before/after state is never selected at all.
 */
export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    for (const pattern of SENSITIVE_VALUE_PATTERNS) {
      if (pattern.test(value)) return '[redacted]';
    }
    return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => redactAuditValue(entry, depth + 1));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 50);
    return Object.fromEntries(
      entries.map(([key, entry]) => [
        key,
        SENSITIVE_KEY.test(key) ? '[redacted]' : redactAuditValue(entry, depth + 1),
      ]),
    );
  }
  return value;
}

export interface AuditEntry {
  id: string;
  actorType: string;
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  plainAction: string;
  resourceType: string;
  resourceId: string | null;
  metadata: unknown;
  createdAt: string;
}

export interface AuditFilter {
  actorId?: string | undefined;
  actorType?: string | undefined;
  /** Prefix match, e.g. "identity.organization" or a full action. */
  action?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
  offset: number;
}

const AUDIT_ACTOR_TYPES = ['USER', 'AI', 'SYSTEM', 'SERVICE', 'INTEGRATION'] as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Validate raw audit query parameters; invalid input is an error, never a silent clamp. */
export function parseAuditFilter(input: {
  actorId?: string | undefined;
  actorType?: string | undefined;
  action?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
  offset: number;
}): AuditFilter {
  const filter: AuditFilter = { limit: input.limit, offset: input.offset };
  if (input.actorId !== undefined && input.actorId !== '') {
    if (!UUID_PATTERN.test(input.actorId))
      throw new AdminError('invalid_filter', 'actorId must be a UUID');
    filter.actorId = input.actorId;
  }
  if (input.actorType !== undefined && input.actorType !== '') {
    if (!AUDIT_ACTOR_TYPES.includes(input.actorType as (typeof AUDIT_ACTOR_TYPES)[number]))
      throw new AdminError(
        'invalid_filter',
        `actorType must be one of: ${AUDIT_ACTOR_TYPES.join(', ')}`,
      );
    filter.actorType = input.actorType;
  }
  if (input.action !== undefined && input.action !== '') {
    if (!/^[a-z0-9_.-]{1,128}$/iu.test(input.action))
      throw new AdminError('invalid_filter', 'action must be a plain action name or prefix');
    filter.action = input.action.toLowerCase();
  }
  for (const field of ['from', 'to'] as const) {
    const value = input[field];
    if (value !== undefined && value !== '') {
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime()))
        throw new AdminError('invalid_filter', `${field} must be an ISO date or date-time`);
      filter[field] = parsed.toISOString();
    }
  }
  if (filter.from && filter.to) {
    const spanMs = new Date(filter.to).getTime() - new Date(filter.from).getTime();
    if (spanMs < 0) throw new AdminError('invalid_filter', 'from must be before to');
    if (spanMs > 366 * 24 * 60 * 60 * 1000)
      throw new AdminError('invalid_filter', 'date range must be at most 366 days');
  }
  return filter;
}

/* ------------------------------------------------------------------ */
/* Overview rows (store port so unit tests can fake persistence)       */
/* ------------------------------------------------------------------ */

export interface AdminMemberRow {
  membershipId: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  status: string;
  roleCodes: string[];
  roleIds: string[];
}

export interface AdminOverviewRows {
  organization: {
    id: string;
    name: string;
    slug: string;
    status: string;
    timezone: string;
    locale: string;
    mfaPolicy: string;
    createdAt: string;
    updatedAt: string;
  } | null;
  memberCounts: Record<string, number>;
  members: AdminMemberRow[];
  roles: { id: string; code: string; name: string; isSystem: boolean; memberCount: number }[];
  invitationCounts: Record<string, number>;
  invitations: {
    id: string;
    email: string;
    status: string;
    expiresAt: string;
    createdAt: string;
    roleCodes: string[];
  }[];
  connectionCounts: Record<string, number>;
  connections: {
    id: string;
    connectorKey: string;
    displayName: string;
    status: string;
    healthStatus: string | null;
    healthCheckedAt: string | null;
    lastErrorCode: string | null;
  }[];
  operatorConfigs: { operatorId: string; mode: string; killSwitch: boolean }[];
  tenantKillSwitch: boolean;
  automationCounts: Record<string, number>;
  automationRunCounts: Record<string, number>;
  pendingApprovals: number;
  pendingApprovalsOldestAt: string | null;
  recentAudit: AuditEntry[];
}

export interface AdminStore {
  overviewRows(context: TenantRequestContext): Promise<AdminOverviewRows>;
  auditPage(
    context: TenantRequestContext,
    filter: AuditFilter,
  ): Promise<{ items: AuditEntry[]; total: number }>;
  /** Database + tenant outbox signals for the health panel. */
  healthSignals(context: TenantRequestContext): Promise<{
    outboxPending: number;
    outboxFailed: number;
    outboxOldestPendingAt: string | null;
  }>;
}

export interface AdminDependencies {
  /** BillingService.overview — implicit-trial logic stays with billing. */
  billingOverview: (context: TenantRequestContext) => Promise<{
    subscription: {
      planKey: string;
      status: string;
      periodStart: string;
      periodEnd: string;
      trialEndsAt: string | null;
      implicit: boolean;
    };
    plan: { key: string; nameEn: string; nameAr: string };
    usage: readonly { meterKey: string; usedQuantity: number; state: string }[];
  }>;
  /** OperationsService.stuckItems — totals only are surfaced here. */
  stuckTotals: (context: TenantRequestContext) => Promise<{
    openDeadLetters: number;
    deadLetterProviderActions: number;
    stuckProviderActions: number;
    failedOutboxEvents: number;
    stalePendingOutboxEvents: number;
  }>;
  opaUrl: string;
  aiGatewayUrl?: string | undefined;
  aiGatewayFake: boolean;
  /**
   * Shared-volume worker health snapshot (queue item 20). The worker
   * health server stays loopback-only; when both processes mount the
   * same file the panel shows real worker/NATS/Temporal state instead
   * of unknown. Unconfigured/stale/missing stays honestly unknown.
   */
  workerHealthFile?: string | undefined;
  /** Injectable for tests; defaults to reading workerHealthFile. */
  readWorkerHealthFile?: ((path: string) => Promise<string>) | undefined;
  /** Injectable for tests; defaults to global fetch with a short timeout. */
  fetchFn?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
}

function totalOf(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

export class AdminService {
  private readonly store: AdminStore;
  private readonly now: () => Date;

  public constructor(
    database: PlatformDatabase,
    private readonly deps: AdminDependencies,
    store?: AdminStore,
  ) {
    this.store = store ?? new SqlAdminStore(database);
    this.now = deps.now ?? (() => new Date());
  }

  public async overview(context: TenantRequestContext) {
    requireAdminPermission(context, ADMIN_READ_PERMISSION);
    const rows = await this.store.overviewRows(context);
    if (!rows.organization)
      throw new AdminError('organization_not_found', 'Organization was not found');

    const membersVisible = has(context, 'organization.members.read');
    const connectionsVisible = has(context, 'integrations.read');
    const operatorsVisible = has(context, 'ai.operators.read');
    const automationsVisible = has(context, 'automation.workflows.read');
    const approvalsVisible = has(context, 'policy.approvals.read');
    const auditVisible = has(context, AUDIT_READ_PERMISSION);
    const billingVisible = has(context, 'billing.read');

    const [billing, stuck] = await Promise.all([
      billingVisible ? this.deps.billingOverview(context) : Promise.resolve(null),
      this.deps.stuckTotals(context),
    ]);

    const memberTotal = totalOf(rows.memberCounts);
    const invitationTotal = totalOf(rows.invitationCounts);
    const connectionTotal = totalOf(rows.connectionCounts);

    return {
      generatedAt: this.now().toISOString(),
      organization: has(context, 'organization.read') ? rows.organization : null,
      members: membersVisible
        ? {
            counts: rows.memberCounts,
            total: memberTotal,
            items: rows.members,
            truncated: memberTotal > rows.members.length,
          }
        : null,
      roles: membersVisible ? rows.roles : null,
      invitations: membersVisible
        ? {
            counts: rows.invitationCounts,
            total: invitationTotal,
            items: rows.invitations,
            truncated: invitationTotal > rows.invitations.length,
          }
        : null,
      billing: billing
        ? {
            planKey: billing.plan.key,
            planNameEn: billing.plan.nameEn,
            planNameAr: billing.plan.nameAr,
            status: billing.subscription.status,
            periodStart: billing.subscription.periodStart,
            periodEnd: billing.subscription.periodEnd,
            trialEndsAt: billing.subscription.trialEndsAt,
            implicitTrial: billing.subscription.implicit,
            usage: billing.usage.map((entry) => ({
              meterKey: entry.meterKey,
              usedQuantity: entry.usedQuantity,
              state: entry.state,
            })),
          }
        : null,
      connections: connectionsVisible
        ? {
            counts: rows.connectionCounts,
            total: connectionTotal,
            items: rows.connections,
            truncated: connectionTotal > rows.connections.length,
          }
        : null,
      operators: operatorsVisible
        ? {
            tenantKillSwitch: rows.tenantKillSwitch,
            items: AI_OPERATORS.map((definition) => {
              const config = rows.operatorConfigs.find(
                (entry) => entry.operatorId === definition.id,
              );
              const fallback = defaultTenantOperatorConfig(definition);
              const mode = config?.mode ?? fallback.mode;
              const killSwitch = config?.killSwitch ?? fallback.killSwitch;
              return {
                id: definition.id,
                name: definition.name,
                mode,
                killSwitch,
                configured: config !== undefined,
                effectiveMode: rows.tenantKillSwitch || killSwitch ? 'OFF' : mode,
              };
            }),
          }
        : null,
      automations: automationsVisible
        ? {
            counts: rows.automationCounts,
            total: totalOf(rows.automationCounts),
            runCounts: rows.automationRunCounts,
          }
        : null,
      approvals: approvalsVisible
        ? { pending: rows.pendingApprovals, oldestPendingAt: rows.pendingApprovalsOldestAt }
        : null,
      stuckItems: stuck,
      recentAudit: auditVisible ? rows.recentAudit : null,
      /** Which sections were withheld for missing read permissions. */
      withheld: [
        ...(has(context, 'organization.read') ? [] : ['organization']),
        ...(membersVisible ? [] : ['members', 'roles', 'invitations']),
        ...(billingVisible ? [] : ['billing']),
        ...(connectionsVisible ? [] : ['connections']),
        ...(operatorsVisible ? [] : ['operators']),
        ...(automationsVisible ? [] : ['automations']),
        ...(approvalsVisible ? [] : ['approvals']),
        ...(auditVisible ? [] : ['recentAudit']),
      ],
    };
  }

  public async auditLog(context: TenantRequestContext, filter: AuditFilter) {
    requireAdminPermission(context, ADMIN_READ_PERMISSION);
    requireAdminPermission(context, AUDIT_READ_PERMISSION);
    const page = await this.store.auditPage(context, filter);
    return { items: page.items, total: page.total, limit: filter.limit, offset: filter.offset };
  }

  private async workerSnapshot(): Promise<{
    fresh: boolean;
    degraded: boolean;
    natsConnected: boolean | null;
    temporalReady: boolean | null;
    detail: string;
  }> {
    const unknown = (detail: string) => ({
      fresh: false,
      degraded: false,
      natsConnected: null,
      temporalReady: null,
      detail,
    });
    if (!this.deps.workerHealthFile) {
      return unknown(
        'Worker health file is not configured for the API. Outbox signal below is indirect evidence only.',
      );
    }
    try {
      const read =
        this.deps.readWorkerHealthFile ??
        (async (path: string) => {
          const { readFile } = await import('node:fs/promises');
          return readFile(path, 'utf8');
        });
      const parsed = JSON.parse(await read(this.deps.workerHealthFile)) as {
        updatedAt?: unknown;
        processorsDegraded?: unknown;
        processors?: unknown;
        natsConnected?: unknown;
        recoveryCoordination?: unknown;
        campaignCoordination?: unknown;
      };
      const updatedAt =
        typeof parsed.updatedAt === 'string' ? Date.parse(parsed.updatedAt) : Number.NaN;
      const ageSeconds = (this.now().getTime() - updatedAt) / 1000;
      if (!Number.isFinite(ageSeconds) || ageSeconds < -60 || ageSeconds > 90) {
        return unknown(
          'Worker health snapshot is stale or unreadable; the worker may be down. Outbox signal below is indirect evidence only.',
        );
      }
      const coordination = [parsed.recoveryCoordination, parsed.campaignCoordination];
      const temporalReady = coordination.includes('not_ready')
        ? false
        : coordination.includes('running')
          ? true
          : null;
      const degraded = parsed.processorsDegraded === true || temporalReady === false;
      const processorCount = Array.isArray(parsed.processors) ? parsed.processors.length : 0;
      return {
        fresh: true,
        degraded,
        natsConnected: typeof parsed.natsConnected === 'boolean' ? parsed.natsConnected : null,
        temporalReady,
        detail: degraded
          ? `Worker reported ${String(processorCount)} processors with failures or coordination not ready ${String(Math.max(0, Math.round(ageSeconds)))}s ago.`
          : `Worker reported ${String(processorCount)} processors healthy ${String(Math.max(0, Math.round(ageSeconds)))}s ago.`,
      };
    } catch {
      return unknown(
        'Worker health snapshot could not be read; the worker may be down. Outbox signal below is indirect evidence only.',
      );
    }
  }

  /**
   * Honest system health: only components the API can actually probe
   * report ok/degraded. Worker/NATS/Temporal come from the worker's
   * shared-volume health snapshot when configured and fresh (the
   * worker health server itself stays loopback-only); otherwise they
   * report unknown with the tenant outbox signal as context — never a
   * fabricated green.
   */
  public async health(context: TenantRequestContext) {
    requireAdminPermission(context, ADMIN_READ_PERMISSION);
    const checkedAt = this.now().toISOString();
    const fetchFn = this.deps.fetchFn ?? fetch;

    const probe = async (url: string): Promise<'ok' | 'degraded'> => {
      try {
        const response = await fetchFn(url, { signal: AbortSignal.timeout(1500) });
        return response.ok ? 'ok' : 'degraded';
      } catch {
        return 'degraded';
      }
    };

    const [signals, opaStatus, gatewayStatus, worker] = await Promise.all([
      this.store.healthSignals(context).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const, value: null }),
      ),
      probe(new URL('/health', this.deps.opaUrl).toString()),
      this.deps.aiGatewayFake
        ? Promise.resolve<'degraded'>('degraded')
        : this.deps.aiGatewayUrl
          ? probe(new URL('/health', this.deps.aiGatewayUrl).toString())
          : Promise.resolve<'unknown'>('unknown'),
      this.workerSnapshot(),
    ]);

    const components = [
      {
        key: 'api',
        labelEn: 'API',
        labelAr: 'واجهة البرمجة',
        status: 'ok' as const,
        detail: 'This request was served by the API.',
      },
      {
        key: 'database',
        labelEn: 'Database',
        labelAr: 'قاعدة البيانات',
        status: signals.ok ? ('ok' as const) : ('degraded' as const),
        detail: signals.ok ? 'Tenant-scoped query succeeded.' : 'Tenant-scoped query failed.',
      },
      {
        key: 'policy',
        labelEn: 'Policy engine (OPA)',
        labelAr: 'محرك السياسات',
        status: opaStatus,
        detail: opaStatus === 'ok' ? 'OPA health endpoint answered.' : 'OPA health probe failed.',
      },
      {
        key: 'aiGateway',
        labelEn: 'AI gateway',
        labelAr: 'بوابة الذكاء الاصطناعي',
        status: gatewayStatus,
        detail: this.deps.aiGatewayFake
          ? 'Labelled fake provider is enabled (development only) — not a real model.'
          : this.deps.aiGatewayUrl
            ? gatewayStatus === 'ok'
              ? 'Gateway health endpoint answered.'
              : 'Gateway health probe failed.'
            : 'Not configured — AI operators fail closed and hand over to a person.',
      },
      {
        key: 'worker',
        labelEn: 'Worker',
        labelAr: 'العامل الخلفي',
        status: worker.fresh
          ? worker.degraded
            ? ('degraded' as const)
            : ('ok' as const)
          : ('unknown' as const),
        detail: worker.detail,
      },
      {
        key: 'nats',
        labelEn: 'Event bus (NATS)',
        labelAr: 'ناقل الأحداث',
        status:
          worker.fresh && worker.natsConnected !== null
            ? worker.natsConnected
              ? ('ok' as const)
              : ('degraded' as const)
            : ('unknown' as const),
        detail:
          worker.fresh && worker.natsConnected !== null
            ? worker.natsConnected
              ? 'Worker reports its NATS connection is up.'
              : 'Worker reports its NATS connection is down.'
            : 'No fresh worker snapshot; NATS is not probed from the API.',
      },
      {
        key: 'temporal',
        labelEn: 'Workflow engine (Temporal)',
        labelAr: 'محرك سير العمل',
        status:
          worker.fresh && worker.temporalReady !== null
            ? worker.temporalReady
              ? ('ok' as const)
              : ('degraded' as const)
            : ('unknown' as const),
        detail:
          worker.fresh && worker.temporalReady !== null
            ? worker.temporalReady
              ? 'Worker reports Temporal coordination running.'
              : 'Worker reports Temporal coordination not ready.'
            : 'No fresh worker snapshot; Temporal is not probed from the API.',
      },
    ];

    const overall = components.some((component) => component.status === 'degraded')
      ? 'degraded'
      : components.some((component) => component.status === 'unknown')
        ? 'unknown'
        : 'ok';

    return {
      checkedAt,
      overall,
      components,
      outbox: signals.value
        ? {
            pending: signals.value.outboxPending,
            failed: signals.value.outboxFailed,
            oldestPendingAt: signals.value.outboxOldestPendingAt,
          }
        : null,
    };
  }
}

/* ------------------------------------------------------------------ */
/* SQL store: one tenant transaction, exact counts, capped lists       */
/* ------------------------------------------------------------------ */

function countsByStatus(
  rows: readonly { status: string; count: number }[],
): Record<string, number> {
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}

function auditEntry(row: {
  id: string;
  actor_type: string;
  actor_id: string | null;
  actor_label: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: unknown;
  created_at: Date;
}): AuditEntry {
  return {
    id: row.id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLabel: row.actor_label,
    action: row.action,
    plainAction: plainActionLabel(row.action),
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    metadata: redactAuditValue(row.metadata ?? {}),
    createdAt: row.created_at.toISOString(),
  };
}

class SqlAdminStore implements AdminStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async overviewRows(context: TenantRequestContext): Promise<AdminOverviewRows> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const organization = await sql<{
        id: string;
        name: string;
        slug: string;
        status: string;
        timezone: string;
        locale: string;
        mfa_policy: string;
        created_at: Date;
        updated_at: Date;
      }>`
        select id, name, slug, status, timezone, locale, mfa_policy, created_at, updated_at
        from identity.organizations where id = ${context.tenantId}::uuid
      `.execute(transaction);

      const memberCounts = await sql<{ status: string; count: number }>`
        select status, count(*)::integer as count from identity.memberships
        where tenant_id = ${context.tenantId}::uuid group by status
      `.execute(transaction);
      const members = await sql<{
        membership_id: string;
        email: string | null;
        first_name: string | null;
        last_name: string | null;
        status: string;
        role_codes: string[];
        role_ids: string[];
      }>`
        select membership.id as membership_id, user_record.email,
               user_record.first_name, user_record.last_name, membership.status,
               coalesce(array_agg(distinct role.code) filter (where role.id is not null), array[]::text[]) as role_codes,
               coalesce(array_agg(distinct role.id::text) filter (where role.id is not null), array[]::text[]) as role_ids
        from identity.memberships membership
        join identity.users user_record on user_record.id = membership.user_id
        left join identity.membership_roles membership_role
          on membership_role.tenant_id = membership.tenant_id
         and membership_role.membership_id = membership.id
        left join identity.roles role
          on role.tenant_id = membership_role.tenant_id and role.id = membership_role.role_id
        where membership.tenant_id = ${context.tenantId}::uuid
        group by membership.id, user_record.id
        order by case membership.status when 'ACTIVE' then 0 when 'SUSPENDED' then 1 else 2 end,
                 lower(coalesce(user_record.email, ''))
        limit ${ADMIN_MEMBERS_LIMIT}
      `.execute(transaction);

      const roles = await sql<{
        id: string;
        code: string;
        name: string;
        is_system: boolean;
        member_count: number;
      }>`
        select role.id, role.code, role.name, role.is_system,
               count(distinct membership_role.membership_id)::integer as member_count
        from identity.roles role
        left join identity.membership_roles membership_role
          on membership_role.tenant_id = role.tenant_id and membership_role.role_id = role.id
        where role.tenant_id = ${context.tenantId}::uuid
        group by role.id order by role.code limit 100
      `.execute(transaction);

      const invitationCounts = await sql<{ status: string; count: number }>`
        select status, count(*)::integer as count from identity.organization_invitations
        where tenant_id = ${context.tenantId}::uuid group by status
      `.execute(transaction);
      const invitations = await sql<{
        id: string;
        email: string;
        status: string;
        expires_at: Date;
        created_at: Date;
        role_codes: string[];
      }>`
        select invitation.id, invitation.email, invitation.status,
               invitation.expires_at, invitation.created_at,
               coalesce(array_agg(role.code order by role.code) filter (where role.id is not null), array[]::text[]) as role_codes
        from identity.organization_invitations invitation
        left join identity.organization_invitation_roles invitation_role
          on invitation_role.tenant_id = invitation.tenant_id
         and invitation_role.invitation_id = invitation.id
        left join identity.roles role
          on role.tenant_id = invitation_role.tenant_id and role.id = invitation_role.role_id
        where invitation.tenant_id = ${context.tenantId}::uuid
        group by invitation.id order by invitation.created_at desc
        limit ${ADMIN_INVITATIONS_LIMIT}
      `.execute(transaction);

      const connectionCounts = await sql<{ status: string; count: number }>`
        select status, count(*)::integer as count from integrations.connections
        where tenant_id = ${context.tenantId}::uuid group by status
      `.execute(transaction);
      const connections = await sql<{
        id: string;
        connector_key: string;
        display_name: string;
        status: string;
        health_status: string | null;
        health_checked_at: Date | null;
        last_error_code: string | null;
      }>`
        select connection.id, connection.connector_key, connection.display_name,
               connection.status, connection.last_error_code,
               health.status as health_status, health.checked_at as health_checked_at
        from integrations.connections connection
        left join integrations.connection_health health
          on health.tenant_id = connection.tenant_id and health.connection_id = connection.id
        where connection.tenant_id = ${context.tenantId}::uuid
        order by lower(connection.display_name), connection.id
        limit ${ADMIN_CONNECTIONS_LIMIT}
      `.execute(transaction);

      const operatorConfigs = await sql<{
        operator_id: string;
        mode: string;
        kill_switch: boolean;
      }>`select operator_id, mode, kill_switch from ai.operator_configs`.execute(transaction);
      const tenantControls = await sql<{ kill_switch: boolean }>`
        select kill_switch from ai.operator_tenant_controls
      `.execute(transaction);

      const automationCounts = await sql<{ status: string; count: number }>`
        select status, count(*)::integer as count from automation.automations
        where tenant_id = ${context.tenantId}::uuid group by status
      `.execute(transaction);
      const automationRunCounts = await sql<{ status: string; count: number }>`
        select status, count(*)::integer as count from automation.runs
        where tenant_id = ${context.tenantId}::uuid
          and status in ('RUNNING', 'WAITING', 'WAITING_APPROVAL')
        group by status
      `.execute(transaction);

      const approvals = await sql<{ pending: number; oldest: Date | null }>`
        select count(*)::integer as pending, min(created_at) as oldest
        from policy.approval_requests
        where tenant_id = ${context.tenantId}::uuid and status = 'REQUESTED'
          and expires_at > now()
      `.execute(transaction);

      const recentAudit = await sql<Parameters<typeof auditEntry>[0]>`
        select audit.id, audit.actor_type, audit.actor_id, audit.action,
               audit.resource_type, audit.resource_id, audit.metadata, audit.created_at,
               nullif(trim(concat_ws(' ', actor.first_name, actor.last_name)), '') as actor_label
        from platform.audit_log audit
        left join identity.users actor on actor.id = audit.actor_id
        where audit.tenant_id = ${context.tenantId}::uuid
        order by audit.sequence_no desc limit ${ADMIN_RECENT_AUDIT_LIMIT}
      `.execute(transaction);

      const org = organization.rows[0];
      return {
        organization: org
          ? {
              id: org.id,
              name: org.name,
              slug: org.slug,
              status: org.status,
              timezone: org.timezone,
              locale: org.locale,
              mfaPolicy: org.mfa_policy,
              createdAt: org.created_at.toISOString(),
              updatedAt: org.updated_at.toISOString(),
            }
          : null,
        memberCounts: countsByStatus(memberCounts.rows),
        members: members.rows.map((row) => ({
          membershipId: row.membership_id,
          email: row.email,
          firstName: row.first_name,
          lastName: row.last_name,
          status: row.status,
          roleCodes: row.role_codes,
          roleIds: row.role_ids,
        })),
        roles: roles.rows.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          isSystem: row.is_system,
          memberCount: row.member_count,
        })),
        invitationCounts: countsByStatus(invitationCounts.rows),
        invitations: invitations.rows.map((row) => ({
          id: row.id,
          email: row.email,
          status: row.status,
          expiresAt: row.expires_at.toISOString(),
          createdAt: row.created_at.toISOString(),
          roleCodes: row.role_codes,
        })),
        connectionCounts: countsByStatus(connectionCounts.rows),
        connections: connections.rows.map((row) => ({
          id: row.id,
          connectorKey: row.connector_key,
          displayName: row.display_name,
          status: row.status,
          healthStatus: row.health_status,
          healthCheckedAt: row.health_checked_at?.toISOString() ?? null,
          lastErrorCode: row.last_error_code,
        })),
        operatorConfigs: operatorConfigs.rows.map((row) => ({
          operatorId: row.operator_id,
          mode: row.mode,
          killSwitch: row.kill_switch,
        })),
        tenantKillSwitch: tenantControls.rows[0]?.kill_switch ?? false,
        automationCounts: countsByStatus(automationCounts.rows),
        automationRunCounts: countsByStatus(automationRunCounts.rows),
        pendingApprovals: approvals.rows[0]?.pending ?? 0,
        pendingApprovalsOldestAt: approvals.rows[0]?.oldest?.toISOString() ?? null,
        recentAudit: recentAudit.rows.map(auditEntry),
      };
    });
  }

  public async auditPage(context: TenantRequestContext, filter: AuditFilter) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      // Every filter is a bound parameter; the action prefix pattern
      // escapes LIKE wildcards so it cannot widen the match.
      const actionPattern = filter.action
        ? `${filter.action.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`
        : null;
      const where = sql`
        audit.tenant_id = ${context.tenantId}::uuid
        and (${filter.actorId ?? null}::uuid is null or audit.actor_id = ${filter.actorId ?? null}::uuid)
        and (${filter.actorType ?? null}::text is null or audit.actor_type = ${filter.actorType ?? null})
        and (${actionPattern}::text is null or audit.action like ${actionPattern} escape '\\')
        and (${filter.from ?? null}::timestamptz is null or audit.created_at >= ${filter.from ?? null}::timestamptz)
        and (${filter.to ?? null}::timestamptz is null or audit.created_at <= ${filter.to ?? null}::timestamptz)
      `;
      const total = await sql<{ count: number }>`
        select count(*)::integer as count from platform.audit_log audit where ${where}
      `.execute(transaction);
      const items = await sql<Parameters<typeof auditEntry>[0]>`
        select audit.id, audit.actor_type, audit.actor_id, audit.action,
               audit.resource_type, audit.resource_id, audit.metadata, audit.created_at,
               nullif(trim(concat_ws(' ', actor.first_name, actor.last_name)), '') as actor_label
        from platform.audit_log audit
        left join identity.users actor on actor.id = audit.actor_id
        where ${where}
        order by audit.sequence_no desc
        limit ${filter.limit} offset ${filter.offset}
      `.execute(transaction);
      return { items: items.rows.map(auditEntry), total: total.rows[0]?.count ?? 0 };
    });
  }

  public async healthSignals(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{
        pending: number;
        failed: number;
        oldest_pending: Date | null;
      }>`
        select
          count(*) filter (where status = 'PENDING')::integer as pending,
          count(*) filter (where status = 'FAILED')::integer as failed,
          min(occurred_at) filter (where status = 'PENDING') as oldest_pending
        from platform.outbox_events
        where tenant_id = ${context.tenantId}::uuid
      `.execute(transaction);
      const row = result.rows[0];
      return {
        outboxPending: row?.pending ?? 0,
        outboxFailed: row?.failed ?? 0,
        outboxOldestPendingAt: row?.oldest_pending?.toISOString() ?? null,
      };
    });
  }
}
