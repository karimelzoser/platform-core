import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApprovalRequiredError,
  type CommandExecutor,
  type TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase } from '@platform/database';
import {
  ADMIN_READ_PERMISSION,
  AdminError,
  AdminService,
  parseAuditFilter,
  plainActionLabel,
  redactAuditValue,
  type AdminDependencies,
  type AdminOverviewRows,
  type AdminStore,
  type AuditFilter,
} from './admin.service.js';
import { AutomationsService } from './automations.service.js';
import { IdentityService } from './identity.service.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999';

const ALL_READS = [
  ADMIN_READ_PERMISSION,
  'organization.read',
  'organization.members.read',
  'billing.read',
  'integrations.read',
  'ai.operators.read',
  'automation.workflows.read',
  'policy.approvals.read',
  'audit.read',
];

function context(permissions: string[], tenantId = TENANT_ID): TenantRequestContext {
  return {
    tenantId,
    actorId: '22222222-2222-4222-8222-222222222222',
    subject: 'admin-user',
    requestId: 'request-1',
    correlationId: 'request-1',
    actorType: 'USER',
    permissions,
  } as TenantRequestContext;
}

function fixtureRows(): AdminOverviewRows {
  return {
    organization: {
      id: TENANT_ID,
      name: 'Acme',
      slug: 'acme',
      status: 'ACTIVE',
      timezone: 'Africa/Cairo',
      locale: 'ar',
      mfaPolicy: 'REQUIRED_FOR_PRIVILEGED',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    memberCounts: { ACTIVE: 3, SUSPENDED: 1, REMOVED: 2 },
    members: [
      {
        membershipId: '33333333-3333-4333-8333-333333333333',
        email: 'owner@acme.example',
        firstName: 'Owner',
        lastName: null,
        status: 'ACTIVE',
        roleCodes: ['owner'],
        roleIds: ['44444444-4444-4444-8444-444444444444'],
      },
    ],
    roles: [
      {
        id: '44444444-4444-4444-8444-444444444444',
        code: 'owner',
        name: 'Owner',
        isSystem: true,
        memberCount: 1,
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        code: 'agent',
        name: 'Agent',
        isSystem: true,
        memberCount: 2,
      },
    ],
    invitationCounts: { PENDING: 2, EXPIRED: 1 },
    invitations: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        email: 'new@acme.example',
        status: 'PENDING',
        expiresAt: '2026-12-20T00:00:00.000Z',
        createdAt: '2026-12-13T00:00:00.000Z',
        roleCodes: ['agent'],
      },
    ],
    connectionCounts: { CONNECTED: 2, FAILED: 1, DISCONNECTED: 1 },
    connections: [
      {
        id: '77777777-7777-4777-8777-777777777777',
        connectorKey: 'whatsapp_cloud',
        displayName: 'WhatsApp',
        status: 'CONNECTED',
        healthStatus: 'HEALTHY',
        healthCheckedAt: '2026-12-14T00:00:00.000Z',
        lastErrorCode: null,
      },
    ],
    operatorConfigs: [{ operatorId: 'support', mode: 'APPROVE_EACH', killSwitch: false }],
    tenantKillSwitch: true,
    automationCounts: { ENABLED: 4, DISABLED: 1, DRAFT: 2 },
    automationRunCounts: { RUNNING: 1, WAITING_APPROVAL: 2 },
    pendingApprovals: 5,
    pendingApprovalsOldestAt: '2026-12-13T10:00:00.000Z',
    recentAudit: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        actorType: 'USER',
        actorId: '22222222-2222-4222-8222-222222222222',
        actorLabel: 'Owner',
        action: 'identity.organization.invitation.resend',
        plainAction: 'Invitation resent',
        resourceType: 'identity.organization_invitation',
        resourceId: '66666666-6666-4666-8666-666666666666',
        metadata: {},
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    ],
  };
}

class FakeStore implements AdminStore {
  public seenTenants: string[] = [];
  public seenFilters: AuditFilter[] = [];

  public overviewRows(ctx: TenantRequestContext): Promise<AdminOverviewRows> {
    this.seenTenants.push(ctx.tenantId);
    return Promise.resolve(fixtureRows());
  }

  public auditPage(ctx: TenantRequestContext, filter: AuditFilter) {
    this.seenTenants.push(ctx.tenantId);
    this.seenFilters.push(filter);
    return Promise.resolve({ items: fixtureRows().recentAudit, total: 42 });
  }

  public healthSignals(ctx: TenantRequestContext) {
    this.seenTenants.push(ctx.tenantId);
    return Promise.resolve({
      outboxPending: 3,
      outboxFailed: 1,
      outboxOldestPendingAt: '2026-12-14T01:00:00.000Z',
    });
  }
}

function makeService(store: AdminStore, overrides: Partial<AdminDependencies> = {}): AdminService {
  return new AdminService(
    {} as PlatformDatabase,
    {
      billingOverview: () =>
        Promise.resolve({
          subscription: {
            planKey: 'growth',
            status: 'active',
            periodStart: '2026-12-01T00:00:00.000Z',
            periodEnd: '2027-01-01T00:00:00.000Z',
            trialEndsAt: null,
            implicit: false,
          },
          plan: { key: 'growth', nameEn: 'Growth', nameAr: 'النمو' },
          usage: [{ meterKey: 'ai.operator.run', usedQuantity: 17, state: 'within' }],
        }),
      stuckTotals: () =>
        Promise.resolve({
          openDeadLetters: 1,
          deadLetterProviderActions: 2,
          stuckProviderActions: 0,
          failedOutboxEvents: 1,
          stalePendingOutboxEvents: 4,
        }),
      opaUrl: 'http://opa.internal:8181',
      aiGatewayFake: false,
      fetchFn: () => Promise.resolve(new Response('{}', { status: 200 })),
      now: () => new Date('2026-12-14T08:00:00.000Z'),
      ...overrides,
    },
    store,
  );
}

void test('overview, audit and health deny without admin.settings.read before touching the store', async () => {
  const store: AdminStore = {
    overviewRows: () => Promise.reject(new Error('store must not be touched')),
    auditPage: () => Promise.reject(new Error('store must not be touched')),
    healthSignals: () => Promise.reject(new Error('store must not be touched')),
  };
  const service = makeService(store);
  await assert.rejects(service.overview(context(['billing.read'])), AdminError);
  await assert.rejects(
    service.auditLog(context([ADMIN_READ_PERMISSION]), { limit: 25, offset: 0 }),
    /audit\.read/u,
  );
  await assert.rejects(service.health(context([])), AdminError);
});

void test('overview aggregates exact counts, capped lists and operator modes', async () => {
  const store = new FakeStore();
  const service = makeService(store);
  const overview = await service.overview(context(ALL_READS));

  assert.ok(overview.organization);
  assert.ok(overview.members);
  assert.ok(overview.roles);
  assert.ok(overview.invitations);
  assert.ok(overview.connections);
  assert.ok(overview.automations);
  assert.ok(overview.approvals);
  assert.ok(overview.billing);
  assert.ok(overview.recentAudit);
  assert.ok(overview.operators);
  assert.equal(overview.organization.name, 'Acme');
  assert.equal(overview.members.total, 6);
  assert.equal(overview.members.counts.ACTIVE, 3);
  assert.equal(overview.members.truncated, true);
  assert.equal(overview.roles.length, 2);
  assert.equal(overview.invitations.total, 3);
  assert.equal(overview.connections.total, 4);
  assert.equal(overview.automations.total, 7);
  assert.equal(overview.automations.counts.ENABLED, 4);
  assert.equal(overview.automations.runCounts.WAITING_APPROVAL, 2);
  assert.equal(overview.approvals.pending, 5);
  assert.equal(overview.billing.planKey, 'growth');
  assert.equal(overview.billing.usage[0]?.usedQuantity, 17);
  assert.equal(overview.stuckItems.openDeadLetters, 1);
  assert.equal(overview.recentAudit[0]?.plainAction, 'Invitation resent');
  assert.deepEqual(overview.withheld, []);

  // Tenant kill switch on: every operator effectively OFF, configured
  // mode still shown honestly.
  assert.equal(overview.operators.tenantKillSwitch, true);
  const support = overview.operators.items.find((item) => item.id === 'support');
  assert.ok(support);
  assert.equal(support.mode, 'APPROVE_EACH');
  assert.equal(support.configured, true);
  assert.equal(support.effectiveMode, 'OFF');
  const unconfigured = overview.operators.items.filter((item) => !item.configured);
  assert.ok(unconfigured.length > 0);
  assert.ok(unconfigured.every((item) => item.mode === 'OFF'));
});

void test('overview withholds sections whose own read permission is missing', async () => {
  const service = makeService(new FakeStore());
  const overview = await service.overview(context([ADMIN_READ_PERMISSION]));
  assert.equal(overview.organization, null);
  assert.equal(overview.members, null);
  assert.equal(overview.billing, null);
  assert.equal(overview.connections, null);
  assert.equal(overview.operators, null);
  assert.equal(overview.automations, null);
  assert.equal(overview.approvals, null);
  assert.equal(overview.recentAudit, null);
  // Stuck totals stay: they are gated by admin.settings.read itself,
  // exactly like the existing operations endpoint.
  assert.equal(overview.stuckItems.failedOutboxEvents, 1);
  assert.ok(overview.withheld.includes('billing'));
  assert.ok(overview.withheld.includes('recentAudit'));
});

void test('tenant scope comes from the context only, never from filter input', async () => {
  const store = new FakeStore();
  const service = makeService(store);
  await service.overview(context(ALL_READS, OTHER_TENANT_ID));
  const page = await service.auditLog(
    context(ALL_READS, OTHER_TENANT_ID),
    parseAuditFilter({ action: 'identity', limit: 10, offset: 5 }),
  );
  assert.deepEqual(store.seenTenants, [OTHER_TENANT_ID, OTHER_TENANT_ID]);
  assert.equal(page.total, 42);
  assert.equal(page.limit, 10);
  assert.equal(page.offset, 5);
  assert.equal('tenantId' in (store.seenFilters[0] ?? {}), false);
});

void test('audit filter validation rejects bad input instead of clamping', () => {
  const base = { limit: 25, offset: 0 };
  assert.throws(() => parseAuditFilter({ ...base, actorId: 'not-a-uuid' }), AdminError);
  assert.throws(() => parseAuditFilter({ ...base, actorType: 'ROBOT' }), AdminError);
  assert.throws(() => parseAuditFilter({ ...base, action: 'drop table; --' }), AdminError);
  assert.throws(() => parseAuditFilter({ ...base, action: 'a'.repeat(129) }), AdminError);
  assert.throws(() => parseAuditFilter({ ...base, from: 'not-a-date' }), AdminError);
  assert.throws(
    () => parseAuditFilter({ ...base, from: '2026-12-02', to: '2026-12-01' }),
    AdminError,
  );
  assert.throws(() => parseAuditFilter({ ...base, from: '2024-01-01', to: '2026-01-02' }), /366/u);
  const parsed = parseAuditFilter({
    ...base,
    actorType: 'AI',
    action: 'Identity.Organization',
    from: '2026-12-01',
    to: '2026-12-14',
  });
  assert.equal(parsed.action, 'identity.organization');
  assert.equal(parsed.actorType, 'AI');
  assert.equal(parsed.from, '2026-12-01T00:00:00.000Z');
});

void test('audit metadata redaction removes secrets and bounds values', () => {
  const redacted = redactAuditValue({
    planKey: 'growth',
    apiKey: 'sk-live-1234567890',
    nested: { authorization: 'Bearer abc.def', note: 'token is sk-abcdefgh12345678 ok' },
    reference: 'secret://vault/whatsapp/token',
    jwt: 'eyJabcdefghij.klmnopqrst.uvwxyz',
    long: 'x'.repeat(500),
    count: 3,
  }) as Record<string, unknown>;
  assert.equal(redacted.planKey, 'growth');
  assert.equal(redacted.apiKey, '[redacted]');
  assert.deepEqual(redacted.nested, { authorization: '[redacted]', note: '[redacted]' });
  assert.equal(redacted.reference, '[redacted]');
  assert.equal(redacted.jwt, '[redacted]');
  assert.equal((redacted.long as string).length, 201);
  assert.equal(redacted.count, 3);
  assert.equal(JSON.stringify(redacted).includes('sk-'), false);
});

void test('plain action labels cover admin actions and humanize the rest', () => {
  assert.equal(plainActionLabel('automation.automations.pause_all'), 'All automations paused');
  assert.equal(plainActionLabel('crm.customer.tagged'), 'Crm Customer Tagged');
});

void test('health reports unknown for unprobed components, never fake green', async () => {
  const service = makeService(new FakeStore());
  const health = await service.health(context([ADMIN_READ_PERMISSION]));
  const byKey = Object.fromEntries(health.components.map((entry) => [entry.key, entry.status]));
  assert.equal(byKey.api, 'ok');
  assert.equal(byKey.database, 'ok');
  assert.equal(byKey.policy, 'ok');
  assert.equal(byKey.aiGateway, 'unknown');
  assert.equal(byKey.worker, 'unknown');
  assert.equal(byKey.nats, 'unknown');
  assert.equal(byKey.temporal, 'unknown');
  assert.equal(health.overall, 'unknown');
  assert.equal(health.outbox?.pending, 3);
});

void test('health degrades honestly when a probe fails or the fake gateway is on', async () => {
  const failing = makeService(new FakeStore(), {
    fetchFn: () => Promise.reject(new Error('connection refused')),
  });
  const degraded = await failing.health(context([ADMIN_READ_PERMISSION]));
  assert.equal(degraded.components.find((entry) => entry.key === 'policy')?.status, 'degraded');
  assert.equal(degraded.overall, 'degraded');

  const fake = makeService(new FakeStore(), { aiGatewayFake: true });
  const fakeHealth = await fake.health(context([ADMIN_READ_PERMISSION]));
  const gateway = fakeHealth.components.find((entry) => entry.key === 'aiGateway');
  assert.ok(gateway);
  assert.equal(gateway.status, 'degraded');
  assert.match(gateway.detail, /fake/iu);
});

void test('health shows real worker state from a fresh health-file snapshot', async () => {
  const snapshot = (updatedAt: string, degraded: boolean) =>
    JSON.stringify({
      updatedAt,
      processorsDegraded: degraded,
      processors: [{ name: 'outbox-publisher' }, { name: 'automation-runs' }],
      natsConnected: true,
      recoveryCoordination: 'running',
      campaignCoordination: 'running',
    });
  const fresh = makeService(new FakeStore(), {
    workerHealthFile: '/shared/worker-health.json',
    readWorkerHealthFile: () => Promise.resolve(snapshot('2026-12-14T07:59:50.000Z', false)),
  });
  const health = await fresh.health(context([ADMIN_READ_PERMISSION]));
  const byKey = Object.fromEntries(health.components.map((entry) => [entry.key, entry.status]));
  assert.equal(byKey.worker, 'ok');
  assert.equal(byKey.nats, 'ok');
  assert.equal(byKey.temporal, 'ok');

  const degraded = makeService(new FakeStore(), {
    workerHealthFile: '/shared/worker-health.json',
    readWorkerHealthFile: () => Promise.resolve(snapshot('2026-12-14T07:59:50.000Z', true)),
  });
  const degradedHealth = await degraded.health(context([ADMIN_READ_PERMISSION]));
  assert.equal(
    degradedHealth.components.find((entry) => entry.key === 'worker')?.status,
    'degraded',
  );

  const stale = makeService(new FakeStore(), {
    workerHealthFile: '/shared/worker-health.json',
    readWorkerHealthFile: () => Promise.resolve(snapshot('2026-12-14T07:00:00.000Z', false)),
  });
  const staleHealth = await stale.health(context([ADMIN_READ_PERMISSION]));
  assert.equal(staleHealth.components.find((entry) => entry.key === 'worker')?.status, 'unknown');
});

/* HIGH controls park through the canonical command executor. */

function parkingExecutor(captured: { action?: string; permission?: string; risk?: string }) {
  return {
    execute: (definition: { action: string; permission: string; risk: string }) => {
      captured.action = definition.action;
      captured.permission = definition.permission;
      captured.risk = definition.risk;
      return Promise.reject(
        new ApprovalRequiredError({
          approvalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 3_600_000),
          actionDigest: 'digest',
          action: definition.action,
          permission: definition.permission,
          risk: 'HIGH',
          resourceType: 'test',
          resourceId: TENANT_ID,
          requestedBy: '22222222-2222-4222-8222-222222222222',
        }),
      );
    },
  } as unknown as CommandExecutor;
}

void test('automation pause-all is a HIGH canonical command that parks', async () => {
  const captured: { action?: string; permission?: string; risk?: string } = {};
  const service = new AutomationsService({} as PlatformDatabase, parkingExecutor(captured));
  await assert.rejects(
    service.pauseAll(context(['automation.workflows.publish']), 'idem-1'),
    ApprovalRequiredError,
  );
  assert.equal(captured.action, 'automation.automations.pause_all');
  assert.equal(captured.permission, 'automation.workflows.publish');
  assert.equal(captured.risk, 'HIGH');
});

void test('invitation resend is a HIGH canonical command that parks', async () => {
  const captured: { action?: string; permission?: string; risk?: string } = {};
  const service = new IdentityService({} as PlatformDatabase, parkingExecutor(captured));
  await assert.rejects(
    service.resendInvitation(
      context(['organization.members.invite']),
      'idem-2',
      '66666666-6666-4666-8666-666666666666',
    ),
    ApprovalRequiredError,
  );
  assert.equal(captured.action, 'identity.organization.invitation.resend');
  assert.equal(captured.permission, 'organization.members.invite');
  assert.equal(captured.risk, 'HIGH');
});
