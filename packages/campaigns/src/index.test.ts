import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  campaignAudienceSnapshotHash,
  campaignIsTerminal,
  campaignRecipientKey,
  campaignWorkflowId,
  campaignWorkflowReferenceSchema,
  evaluateCampaignEligibility,
  isWithinSendWindow,
} from './index.js';

const tenant = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const run = 'aaaaaaaa-0000-0000-0000-000000000901';
const customer = 'aaaaaaaa-0000-0000-0000-000000000902';

void test('recipient identity is deterministic per run/customer/channel', () => {
  const key = campaignRecipientKey({
    tenantId: tenant,
    runId: run,
    customerId: customer,
    channel: 'WHATSAPP',
  });
  assert.equal(
    key,
    campaignRecipientKey({
      tenantId: tenant,
      runId: run,
      customerId: customer,
      channel: 'WHATSAPP',
    }),
  );
  assert.notEqual(
    key,
    campaignRecipientKey({ tenantId: tenant, runId: run, customerId: customer, channel: 'EMAIL' }),
  );
  assert.match(key, /^[0-9a-f]{64}$/u);
  assert.equal(campaignWorkflowId(tenant, run), `campaigns:${tenant}:${run}`);
  assert.throws(() => campaignWorkflowId('arbitrary', run));
});

void test('audience snapshot hash is order-independent and content-sensitive', () => {
  assert.equal(campaignAudienceSnapshotHash(['a', 'b']), campaignAudienceSnapshotHash(['b', 'a']));
  assert.notEqual(campaignAudienceSnapshotHash(['a']), campaignAudienceSnapshotHash(['a', 'b']));
});

void test('only explicit unsuppressed opt-in with a dispatchable conversation is eligible', () => {
  const base = {
    customerStatus: 'ACTIVE',
    consentStatus: 'OPTED_IN',
    consentSuppressedUntil: null,
    campaignSuppressed: false,
    hasDispatchableConversation: true,
    now: new Date('2026-12-13T10:00:00Z'),
  };
  assert.deepEqual(evaluateCampaignEligibility(base), { eligible: true });
  assert.equal(evaluateCampaignEligibility({ ...base, consentStatus: 'UNKNOWN' }).eligible, false);
  assert.equal(evaluateCampaignEligibility({ ...base, consentStatus: null }).eligible, false);
  assert.equal(
    evaluateCampaignEligibility({ ...base, consentStatus: 'OPTED_OUT' }).eligible,
    false,
  );
  assert.equal(evaluateCampaignEligibility({ ...base, campaignSuppressed: true }).eligible, false);
  assert.equal(
    evaluateCampaignEligibility({
      ...base,
      consentSuppressedUntil: new Date('2026-12-14T10:00:00Z'),
    }).eligible,
    false,
  );
  assert.equal(
    evaluateCampaignEligibility({ ...base, hasDispatchableConversation: false }).eligible,
    false,
  );
  assert.equal(evaluateCampaignEligibility({ ...base, customerStatus: 'BLOCKED' }).eligible, false);
});

void test('send window is evaluated in the campaign timezone', () => {
  // 10:00 UTC is 12:00 in Africa/Cairo (UTC+2 in December).
  const now = new Date('2026-12-13T10:00:00Z');
  assert.equal(
    isWithinSendWindow({
      now,
      timezone: 'Africa/Cairo',
      sendWindowStart: '09:00',
      sendWindowEnd: '21:00',
    }),
    true,
  );
  assert.equal(
    isWithinSendWindow({
      now,
      timezone: 'Africa/Cairo',
      sendWindowStart: '13:00',
      sendWindowEnd: '21:00',
    }),
    false,
  );
  assert.equal(
    isWithinSendWindow({ now, timezone: 'UTC', sendWindowStart: '09:00', sendWindowEnd: '10:00' }),
    false,
  );
});

void test('terminal states and workflow reference shape', () => {
  for (const status of ['COMPLETED', 'CANCELLED', 'FAILED'])
    assert.equal(campaignIsTerminal(status), true);
  for (const status of ['SCHEDULED', 'RUNNING', 'PAUSED'])
    assert.equal(campaignIsTerminal(status), false);
  assert.equal(campaignWorkflowReferenceSchema.safeParse({ workflowId: 'x' }).success, false);
});

void test('recipient key hash input is unchanged and invalid input still throws', () => {
  // Pins the exact pre-optimisation hash input so frozen recipient
  // identity can never silently change under the faster validator.
  const expected = createHash('sha256')
    .update([tenant, run, customer, 'WHATSAPP'].join(':'))
    .digest('hex');
  assert.equal(
    campaignRecipientKey({
      tenantId: tenant,
      runId: run,
      customerId: customer,
      channel: 'WHATSAPP',
    }),
    expected,
  );
  assert.throws(() =>
    campaignRecipientKey({
      tenantId: 'nope',
      runId: run,
      customerId: customer,
      channel: 'WHATSAPP',
    }),
  );
  assert.throws(() =>
    campaignRecipientKey({
      tenantId: tenant,
      runId: run,
      customerId: customer,
      channel: 'SMS' as never,
    }),
  );
});
