import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compileConfiguration,
  diffConfiguration,
  type CurrentConfigurationState,
} from './configuration-compiler.js';
import { parseConfigurationSnapshot, simulateConfiguration } from './configuration-simulation.js';

const automationId = 'aaaaaaaa-0000-0000-0000-000000000901';
const otherAutomationId = 'aaaaaaaa-0000-0000-0000-000000000902';
const assigneeId = 'aaaaaaaa-0000-0000-0000-000000000903';

function definition() {
  return {
    trigger: { eventType: 'tickets.record.created' },
    steps: [
      {
        kind: 'action',
        action: 'tickets.record.assign',
        inputs: {
          ticketId: { source: 'field', field: 'event.ticketId' },
          assigneeId: { source: 'literal', value: assigneeId },
        },
      },
    ],
  };
}

const organizationItem = {
  kind: 'organization_profile',
  name: 'Acme Two',
  locale: 'ar-EG',
  timezone: 'Africa/Cairo',
  profileOwnerMembershipId: null,
};

const businessItem = {
  kind: 'business_profile',
  countryCode: 'EG',
  currencyCode: 'EGP',
  timezone: 'Africa/Cairo',
  locale: 'ar-EG',
  industryCode: 'RETAIL',
  customerModel: 'B2C',
  commerceModel: 'ECOMMERCE',
  monthlyOrderVolumeBand: '101_1000',
  monthlyConversationVolumeBand: '101_1000',
  goals: ['SUPPORT_AUTOMATION'],
};

function currentState(
  overrides: Partial<CurrentConfigurationState> = {},
): CurrentConfigurationState {
  return {
    businessProfile: null,
    organizationProfile: {
      name: 'Acme',
      locale: 'ar-EG',
      timezone: 'Africa/Cairo',
      profileOwnerMembershipId: null,
    },
    automations: {},
    ...overrides,
  };
}

const ALL_PERMISSIONS = ['organization.update', 'automation.workflows.update'];

void test('preview traces the exact compiled plan and diff, deterministically', () => {
  const items = [organizationItem, businessItem];
  const input = { items, current: currentState(), permissions: ALL_PERMISSIONS };
  const first = simulateConfiguration(input);
  const second = simulateConfiguration(input);
  assert.deepEqual(first, second);
  assert.equal(first.sideEffects, 'none');
  assert.equal(first.canApply, true);

  // Shared-semantics proof: steps and diff lines are the compiler's own.
  const compiled = compileConfiguration(items);
  assert.equal(first.planDigest, compiled.digest);
  assert.deepEqual(
    first.steps.map((step) => [step.sequence, step.action, step.permission]),
    compiled.steps.map((step) => [step.sequence, step.action, step.permission]),
  );
  assert.deepEqual(
    first.steps.map((step) => step.lines),
    diffConfiguration(compiled, currentState()).map((entry) => entry.lines),
  );
  assert.deepEqual(
    first.steps.map((step) => [step.change, step.status]),
    [
      ['changed', 'would_apply'],
      ['new', 'would_apply'],
    ],
  );
  assert.equal(first.approval.required, true);
  assert.equal(first.approval.risk, 'HIGH');
  assert.match(first.approval.plain, /second person/);
  assert.match(first.summary, /Preview only — nothing was changed/);
  assert.match(first.traceDigest, /^[0-9a-f]{64}$/);

  // A different snapshot is a different trace.
  const other = simulateConfiguration({
    items,
    current: currentState({
      organizationProfile: {
        name: 'Acme Two',
        locale: 'ar-EG',
        timezone: 'Africa/Cairo',
        profileOwnerMembershipId: null,
      },
    }),
    permissions: ALL_PERMISSIONS,
  });
  assert.equal(other.steps[0]?.change, 'unchanged');
  assert.notEqual(other.traceDigest, first.traceDigest);
  assert.equal(other.planDigest, first.planDigest);
});

void test('validation errors, bundle state and missing permissions block every step', () => {
  const invalid = simulateConfiguration({
    items: [{ kind: 'raw_sql', query: 'select 1' }],
    current: currentState(),
    permissions: ALL_PERMISSIONS,
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.canApply, false);
  assert.match(invalid.blockedReasons.join('\n'), /problems to fix first/);

  const superseded = simulateConfiguration({
    items: [organizationItem],
    current: currentState(),
    permissions: ALL_PERMISSIONS,
    source: { type: 'bundle', id: automationId, version: 2, status: 'SUPERSEDED' },
  });
  assert.equal(superseded.canApply, false);
  assert.match(superseded.blockedReasons.join('\n'), /Use Roll back/);
  assert.deepEqual(
    superseded.steps.map((step) => step.status),
    ['blocked'],
  );

  const noPermission = simulateConfiguration({
    items: [organizationItem],
    current: currentState(),
    permissions: [],
  });
  assert.deepEqual(noPermission.permissions.missing, ['organization.update']);
  assert.match(noPermission.blockedReasons.join('\n'), /you do not hold: organization\.update/);
  assert.equal(noPermission.effects.commandsWouldRun, 0);
});

void test('a missing automation fails its step and later steps are not attempted', () => {
  const items = [
    organizationItem,
    {
      kind: 'automation_draft',
      automationId,
      name: 'Assign urgent',
      description: null,
      definition: definition(),
    },
    {
      kind: 'automation_draft',
      automationId: otherAutomationId,
      name: 'Second',
      description: null,
      definition: definition(),
    },
  ];
  const result = simulateConfiguration({
    items,
    current: currentState({
      automations: {
        [automationId]: null,
        [otherAutomationId]: {
          name: 'Second',
          description: null,
          status: 'DRAFT',
          definition: definition() as never,
        },
      },
    }),
    permissions: ALL_PERMISSIONS,
  });
  assert.equal(result.canApply, false);
  assert.deepEqual(
    result.steps.map((step) => step.status),
    ['would_apply', 'would_fail', 'not_attempted'],
  );
  assert.equal(result.effects.missing, 1);
  assert.match(result.summary, /stop part-way/);
  assert.match(result.steps[1]?.effect ?? '', /no longer exists/);
});

void test('synthetic snapshots are validated by the compiler itself', () => {
  const good = parseConfigurationSnapshot({
    organizationProfile: {
      name: 'Snapshot Co',
      locale: 'en',
      timezone: 'Asia/Dubai',
      profileOwnerMembershipId: null,
    },
    businessProfile: null,
    automations: { [automationId]: null },
  });
  assert.deepEqual(good.errors, []);
  assert.ok(good.state);
  assert.equal(good.state.organizationProfile.name, 'Snapshot Co');
  assert.equal(good.state.automations[automationId], null);

  const unknownField = parseConfigurationSnapshot({
    organizationProfile: {
      name: 'Snapshot Co',
      locale: 'en',
      timezone: 'Asia/Dubai',
      profileOwnerMembershipId: null,
      mfaPolicy: 'OPTIONAL',
    },
  });
  assert.equal(unknownField.state, null);
  assert.match(unknownField.errors.join('\n'), /Test snapshot:/);

  const contradictory = parseConfigurationSnapshot({
    organizationProfile: {
      name: 'Snapshot Co',
      locale: 'en',
      timezone: 'Asia/Dubai',
      profileOwnerMembershipId: null,
    },
    businessProfile: Object.fromEntries(
      Object.entries(businessItem).filter(([key]) => key !== 'kind'),
    ),
  });
  assert.equal(contradictory.state, null);
  assert.match(contradictory.errors.join('\n'), /Timezone is set to/);

  assert.equal(parseConfigurationSnapshot('nope').state, null);
  assert.match(
    parseConfigurationSnapshot({ organizationProfile: {}, extra: true }).errors.join('\n'),
    /unknown parts: extra/,
  );
});
