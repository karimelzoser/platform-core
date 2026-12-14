import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BULK_INSERT_CHUNK_SIZE,
  CAMPAIGN_DISPATCH_LEASE_SECONDS,
  chunked,
  CampaignDispatchStoppedError,
  assertCampaignDispatchable,
  campaignRecipientLinkKey,
  campaignRecipientMessageKey,
  campaignRecipientReserveKey,
  dispatchLeaseIsFresh,
} from './campaigns.service.js';

const recipientId = '22222222-2222-4222-8222-222222222222';
const otherRecipientId = '33333333-3333-4333-8333-333333333333';

void test('message and link idempotency keys derive from recipient identity only', () => {
  // The same recipient always maps to the same keys, regardless of which
  // batch key a retry carries, so a fresh-key retry replays the Messaging
  // command instead of sending a second message.
  assert.equal(
    campaignRecipientMessageKey(recipientId),
    `campaigns:recipient:${recipientId}:message`,
  );
  assert.equal(campaignRecipientLinkKey(recipientId), `campaigns:recipient:${recipientId}:link`);
  assert.notEqual(
    campaignRecipientMessageKey(recipientId),
    campaignRecipientMessageKey(otherRecipientId),
  );
  assert.notEqual(campaignRecipientMessageKey(recipientId), campaignRecipientLinkKey(recipientId));
  for (const key of [
    campaignRecipientMessageKey(recipientId),
    campaignRecipientLinkKey(recipientId),
  ]) {
    assert.ok(key.length >= 16 && key.length <= 200);
  }
});

void test('reserve key is caller-scoped but bounded for maximum-length batch keys', () => {
  const reserveKey = campaignRecipientReserveKey(recipientId, 'k'.repeat(200));
  assert.ok(reserveKey.length >= 16 && reserveKey.length <= 200);
  // Same batch key replays its own reservation; a different dispatcher with
  // a fresh batch key must execute reserve and hit the lease claim check.
  assert.equal(reserveKey, campaignRecipientReserveKey(recipientId, 'k'.repeat(200)));
  assert.notEqual(reserveKey, campaignRecipientReserveKey(recipientId, 'another-batch-key-0001'));
  assert.notEqual(reserveKey, campaignRecipientReserveKey(otherRecipientId, 'k'.repeat(200)));
});

void test('dispatch status re-check only allows a running campaign and run', () => {
  assert.doesNotThrow(() => {
    assertCampaignDispatchable('RUNNING', 'RUNNING');
  });
  for (const [campaignStatus, runStatus] of [
    ['PAUSED', 'PAUSED'],
    ['CANCELLED', 'CANCELLED'],
    ['RUNNING', 'PAUSED'],
    ['PAUSED', 'RUNNING'],
    ['COMPLETED', 'COMPLETED'],
    ['RUNNING', 'MISSING'],
  ] as const) {
    assert.throws(() => {
      assertCampaignDispatchable(campaignStatus, runStatus);
    }, CampaignDispatchStoppedError);
  }
});

void test('dispatch lease is fresh only inside the lease window', () => {
  const now = new Date('2026-12-14T10:00:00.000Z');
  assert.equal(dispatchLeaseIsFresh(null, now), false);
  assert.equal(dispatchLeaseIsFresh(now, now), true);
  assert.equal(
    dispatchLeaseIsFresh(
      new Date(now.getTime() - (CAMPAIGN_DISPATCH_LEASE_SECONDS - 1) * 1000),
      now,
    ),
    true,
  );
  assert.equal(
    dispatchLeaseIsFresh(new Date(now.getTime() - CAMPAIGN_DISPATCH_LEASE_SECONDS * 1000), now),
    false,
  );
  assert.equal(
    dispatchLeaseIsFresh(
      new Date(now.getTime() - (CAMPAIGN_DISPATCH_LEASE_SECONDS + 60) * 1000),
      now,
    ),
    false,
  );
});

void test('bulk insert chunking preserves order and bounds round trips', () => {
  const items = Array.from({ length: 10_000 }, (_, index) => index);
  const chunks = chunked(items, BULK_INSERT_CHUNK_SIZE);
  assert.equal(chunks.length, 20);
  assert.deepEqual(chunks.flat(), items);
  assert.ok(chunks.every((chunk) => chunk.length <= BULK_INSERT_CHUNK_SIZE));
  // 500 rows x 12 recipient columns stays under the 65535 parameter cap.
  assert.ok(BULK_INSERT_CHUNK_SIZE * 12 < 65_535);
  assert.deepEqual(chunked([], BULK_INSERT_CHUNK_SIZE), []);
  assert.throws(() => chunked(items, 0), /positive integer/);
});
