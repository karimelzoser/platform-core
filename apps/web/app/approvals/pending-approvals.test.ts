import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePending, pendingKey } from '../pending-approvals';

void test('pending approvals are keyed by action and resource', () => {
  assert.equal(pendingKey('campaigns.campaign.launch', 'abc'), 'campaigns.campaign.launch:abc');
});

void test('stored pending approvals parse and junk is dropped', () => {
  const raw = JSON.stringify({
    'a:1': { approvalId: 'id-1', action: 'a', resourceId: '1', requestedAt: 'now' },
    bad: { nope: true },
  });
  assert.deepEqual(Object.keys(parsePending(raw)), ['a:1']);
  assert.deepEqual(parsePending('not json'), {});
  assert.deepEqual(parsePending(null), {});
});

void test('submitted fields and chosen button survive storage, junk fields are dropped', () => {
  const raw = JSON.stringify({
    'a:1': {
      approvalId: 'id-1',
      action: 'a',
      resourceId: '1',
      requestedAt: 'now',
      fields: { decision: ['APPROVE'], note: ['hi'] },
      submitter: { name: 'decision', value: 'APPROVE' },
    },
    'b:2': {
      approvalId: 'id-2',
      action: 'b',
      resourceId: '2',
      requestedAt: 'now',
      fields: { note: 'not-an-array' },
      submitter: { name: 3 },
    },
  });
  const parsed = parsePending(raw);
  const kept = parsed['a:1'];
  const dropped = parsed['b:2'];
  assert.ok(kept && dropped);
  assert.deepEqual(kept.fields, { decision: ['APPROVE'], note: ['hi'] });
  assert.deepEqual(kept.submitter, { name: 'decision', value: 'APPROVE' });
  assert.equal(dropped.fields, undefined);
  assert.equal(dropped.submitter, undefined);
});
