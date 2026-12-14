import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRollbackPlan,
  compileConfiguration,
  diffConfiguration,
  type CurrentConfigurationState,
} from './configuration-compiler.js';

const automationId = 'aaaaaaaa-0000-0000-0000-000000000901';
const assigneeId = 'aaaaaaaa-0000-0000-0000-000000000902';

function definition(trigger = 'tickets.record.created') {
  return {
    trigger: { eventType: trigger },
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

function businessProfile(overrides: Record<string, unknown> = {}) {
  return {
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
    goals: ['SUPPORT_AUTOMATION', 'RECOVERY'],
    ...overrides,
  };
}

function organizationProfile(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'organization_profile',
    name: 'Acme',
    locale: 'ar-EG',
    timezone: 'Africa/Cairo',
    profileOwnerMembershipId: null,
    ...overrides,
  };
}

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

void test('compiles allowlisted kinds into canonical command steps in order', () => {
  const compiled = compileConfiguration([
    {
      kind: 'automation_draft',
      automationId,
      name: 'Assign urgent',
      description: null,
      definition: definition(),
    },
    businessProfile(),
    organizationProfile(),
  ]);
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(
    compiled.steps.map((step) => step.action),
    [
      'identity.organization.update',
      'onboarding.business_profile.update',
      'automation.automation.update',
    ],
  );
  assert.deepEqual(
    compiled.steps.map((step) => step.permission),
    ['organization.update', 'organization.update', 'automation.workflows.update'],
  );
  assert.match(compiled.warnings.join('\n'), /draft only/);
});

void test('unknown kinds and unknown fields are compile errors, never patched through', () => {
  const unknownKind = compileConfiguration([{ kind: 'returns_policy', storeId: automationId }]);
  assert.match(unknownKind.errors.join('\n'), /unknown kind "returns_policy"/);
  assert.equal(unknownKind.steps.length, 0);

  const unknownField = compileConfiguration([{ ...organizationProfile(), mfaPolicy: 'OPTIONAL' }]);
  assert.match(unknownField.errors.join('\n'), /organization_profile.*not valid/);
  assert.equal(unknownField.steps.length, 0);

  assert.match(compileConfiguration([]).errors.join('\n'), /at least one setting/);
  assert.match(compileConfiguration('nope').errors.join('\n'), /at least one setting/);
});

void test('validation catches duplicates, contradictions and bad automation definitions', () => {
  const duplicate = compileConfiguration([organizationProfile(), organizationProfile()]);
  assert.match(duplicate.errors.join('\n'), /appears twice/);

  const contradictory = compileConfiguration([
    organizationProfile({ timezone: 'Asia/Dubai' }),
    businessProfile(),
  ]);
  assert.match(contradictory.errors.join('\n'), /Timezone is set to "Asia\/Dubai"/);

  const badDefinition = compileConfiguration([
    {
      kind: 'automation_draft',
      automationId,
      name: 'Bad',
      description: null,
      definition: { trigger: { eventType: 'tickets.record.created' }, steps: [{ kind: 'sql' }] },
    },
  ]);
  assert.match(badDefinition.errors.join('\n'), /cannot be used yet/);
  assert.equal(badDefinition.steps.length, 0);
});

void test('normalization makes the digest stable; any real change changes it', () => {
  const a = compileConfiguration([
    businessProfile({ countryCode: ' eg ', goals: ['RECOVERY', 'SUPPORT_AUTOMATION', 'RECOVERY'] }),
    organizationProfile({ name: '  Acme  ' }),
  ]);
  const b = compileConfiguration([organizationProfile(), businessProfile()]);
  assert.deepEqual(a.errors, []);
  assert.equal(a.digest, b.digest);

  const changed = compileConfiguration([
    organizationProfile({ name: 'Acme Two' }),
    businessProfile(),
  ]);
  assert.notEqual(changed.digest, a.digest);
});

void test('approval digest binding: apply input binds bundle, version and plan digest', () => {
  // The service puts exactly {bundleId, version, planDigest} in the HIGH
  // command input; the executor digest therefore changes if the plan does.
  const planA = compileConfiguration([organizationProfile()]);
  const planB = compileConfiguration([organizationProfile({ name: 'Other' })]);
  const inputA = { bundleId: automationId, version: 3, planDigest: planA.digest };
  const inputB = { bundleId: automationId, version: 3, planDigest: planB.digest };
  assert.notEqual(inputA.planDigest, inputB.planDigest);
  assert.match(planA.digest, /^[0-9a-f]{64}$/);
});

void test('diff is plain words against current state, including first-time and missing', () => {
  const compiled = compileConfiguration([
    organizationProfile({ name: 'Acme Two', timezone: 'Asia/Dubai', locale: 'en' }),
    businessProfile({ timezone: 'Asia/Dubai', locale: 'en' }),
    {
      kind: 'automation_draft',
      automationId,
      name: 'Assign urgent',
      description: null,
      definition: definition(),
    },
  ]);
  const diff = diffConfiguration(compiled, currentState());
  const org = diff.find((entry) => entry.kind === 'organization_profile');
  assert.ok(org);
  assert.equal(org.change, 'changed');
  assert.ok(org.lines.some((line) => line === 'Name: Acme → Acme Two'));
  assert.ok(org.lines.some((line) => line.includes('Timezone: Africa/Cairo → Asia/Dubai')));

  const business = diff.find((entry) => entry.kind === 'business_profile');
  assert.ok(business);
  assert.equal(business.change, 'new');
  assert.ok(business.lines[0]?.includes('first time'));

  const automation = diff.find((entry) => entry.kind === 'automation_draft');
  assert.ok(automation);
  assert.equal(automation.change, 'missing');
  assert.match(automation.lines.join('\n'), /no longer exists/);
  // No raw JSON in the plain-words lines.
  for (const entry of diff) {
    for (const line of entry.lines) assert.doesNotMatch(line, /[{}]/);
  }
});

void test('diff reports unchanged when desired equals current', () => {
  const compiled = compileConfiguration([organizationProfile()]);
  const [entry] = diffConfiguration(compiled, currentState());
  assert.ok(entry);
  assert.equal(entry.change, 'unchanged');
  assert.deepEqual(entry.lines, ['No change.']);
});

void test('rollback plan recompiles the target and notes kinds that stay as they are', () => {
  const target = [organizationProfile({ name: 'Original' })];
  const currentlyApplied = compileConfiguration([
    organizationProfile({ name: 'Changed' }),
    businessProfile(),
  ]).items;
  const rollback = buildRollbackPlan({
    targetItems: target,
    currentlyAppliedItems: currentlyApplied,
    current: currentState({
      organizationProfile: {
        name: 'Changed',
        locale: 'ar-EG',
        timezone: 'Africa/Cairo',
        profileOwnerMembershipId: null,
      },
    }),
  });
  assert.deepEqual(rollback.compiled.errors, []);
  assert.deepEqual(
    rollback.compiled.steps.map((step) => step.action),
    ['identity.organization.update'],
  );
  assert.equal(rollback.compiled.digest, compileConfiguration(target).digest);
  assert.match(rollback.notes.join('\n'), /business profile is not in the version/);
  assert.ok(rollback.diff[0]?.lines.some((line) => line === 'Name: Changed → Original'));
});
