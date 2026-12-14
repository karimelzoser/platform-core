import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  CommandDefinition,
  CommandExecutor,
  CommandRequest,
  TenantRequestContext,
} from '@platform/command-execution';
import type { PlatformDatabase } from '@platform/database';
import type { AutomationsService } from './automations.service.js';
import { ConfigurationService } from './configuration.service.js';
import type { IdentityService } from './identity.service.js';
import type { OnboardingService } from './onboarding.service.js';

const context: TenantRequestContext = {
  tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  actorId: 'aaaaaaaa-0000-0000-0000-000000000901',
  subject: 'test-user',
  requestId: 'test-request',
  correlationId: 'test-correlation',
  actorType: 'USER',
  permissions: ['configuration.read', 'configuration.manage', 'configuration.apply'],
};

interface Captured {
  definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>;
  request: CommandRequest<Record<string, unknown>>;
}

function serviceWithCapture(captured: Captured[]): ConfigurationService {
  const commands = {
    execute: (
      definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>,
      request: CommandRequest<Record<string, unknown>>,
    ) => {
      captured.push({ definition, request });
      return Promise.resolve({
        result: {
          bundleId: 'bundle-1',
          blueprintId: 'blueprint-1',
          version: 1,
          status: 'VALIDATED',
          errors: [],
          warnings: [],
        },
        status: 200,
        replayed: false,
      });
    },
  } as unknown as CommandExecutor;
  return new ConfigurationService(
    {} as PlatformDatabase,
    commands,
    {} as IdentityService,
    {} as OnboardingService,
    {} as AutomationsService,
  );
}

const organizationItem = {
  kind: 'organization_profile',
  name: 'Acme',
  locale: 'ar-EG',
  timezone: 'Africa/Cairo',
  profileOwnerMembershipId: null,
};

void test('compile preview validates without touching the database', () => {
  const service = serviceWithCapture([]);
  assert.deepEqual(service.compile([organizationItem]).errors, []);
  assert.match(
    service.compile([{ kind: 'raw_sql', query: 'select 1' }]).errors.join('\n'),
    /unknown kind "raw_sql"/,
  );
});

void test('createBundle goes through the command executor with the plan digest bound', async () => {
  const captured: Captured[] = [];
  const service = serviceWithCapture(captured);
  await service.createBundle(context, 'test-idempotency-key-0001', {
    name: 'Egypt launch setup',
    items: [organizationItem],
  });
  assert.equal(captured.length, 1);
  const [call] = captured as [Captured];
  assert.equal(call.definition.action, 'configuration.bundle.create');
  assert.equal(call.definition.permission, 'configuration.manage');
  assert.equal(call.definition.risk, 'MEDIUM');
  assert.equal(call.definition.resourceIdentity, 'generated');
  assert.match(String(call.request.input['digest']), /^[0-9a-f]{64}$/);
});

void test('createBlueprint binds the same digest and manage permission', async () => {
  const captured: Captured[] = [];
  const service = serviceWithCapture(captured);
  await service.createBlueprint(context, 'test-idempotency-key-0002', {
    name: 'Egypt retail',
    items: [organizationItem],
  });
  const [call] = captured as [Captured];
  assert.equal(call.definition.action, 'configuration.blueprint.create');
  assert.equal(call.definition.permission, 'configuration.manage');
  assert.equal(call.request.input['digest'], service.compile([organizationItem]).digest);
});

void test('invalid names and blueprint ids fail before any command runs', async () => {
  const captured: Captured[] = [];
  const service = serviceWithCapture(captured);
  await assert.rejects(
    service.createBundle(context, 'test-idempotency-key-0003', { name: '  ', items: [] }),
  );
  await assert.rejects(
    service.createBundle(context, 'test-idempotency-key-0004', {
      name: 'From blueprint',
      blueprintId: 'not-a-uuid',
    }),
  );
  assert.equal(captured.length, 0);
});

void test('simulate previews items against a snapshot with zero command execution', async () => {
  const captured: Captured[] = [];
  const service = serviceWithCapture(captured);
  const preview = await service.simulate(context, {
    items: [{ ...organizationItem, name: 'Acme Two' }],
    currentState: {
      organizationProfile: {
        name: 'Acme',
        locale: 'ar-EG',
        timezone: 'Africa/Cairo',
        profileOwnerMembershipId: null,
      },
      businessProfile: null,
      automations: {},
    },
  });
  assert.equal(captured.length, 0);
  assert.equal(preview.sideEffects, 'none');
  assert.equal(preview.steps[0]?.change, 'changed');
  assert.ok(preview.steps[0]?.lines.some((line) => line === 'Name: Acme → Acme Two'));
  // The caller lacks the step permission, so the preview says so plainly.
  assert.deepEqual(preview.permissions.missing, ['organization.update']);
  assert.equal(preview.canApply, false);
});

void test('simulate rejects ambiguous sources and bad snapshots before any command', async () => {
  const captured: Captured[] = [];
  const service = serviceWithCapture(captured);
  await assert.rejects(service.simulate(context, {}), /exactly one of/);
  await assert.rejects(
    service.simulate(context, { items: [organizationItem], bundleId: organizationItem.name }),
    /exactly one of/,
  );
  await assert.rejects(
    service.simulate(context, {
      items: [organizationItem],
      currentState: { organizationProfile: { name: 'x' } },
    }),
    /Test snapshot:/,
  );
  assert.equal(captured.length, 0);
});
