import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approvalActionLabel,
  approvalLabelMaps,
  approvalResourceLabel,
  approvalStatusLabel,
} from './approval-labels';

void test('known approval actions read as plain words, never codes', () => {
  assert.equal(approvalActionLabel('campaigns.campaign.launch'), 'Launch a campaign');
  assert.equal(approvalActionLabel('crm.customer.merge'), 'Merge two customers');
});

void test('unknown approval actions are humanised, not shown raw', () => {
  const label = approvalActionLabel('billing.invoice.void_now');
  assert.equal(label, 'Billing invoice void now');
  assert.ok(!label.includes('.'));
});

void test('statuses and resources read as plain words', () => {
  assert.equal(approvalStatusLabel('REQUESTED'), 'Waiting for approval');
  assert.equal(approvalResourceLabel('campaigns.campaign'), 'Campaign');
});

void test('approval labels are real Arabic in the ar locale', () => {
  assert.equal(approvalActionLabel('campaigns.campaign.launch', 'ar'), 'إطلاق حملة');
  assert.equal(approvalStatusLabel('REQUESTED', 'ar'), 'بانتظار الموافقة');
  assert.equal(approvalResourceLabel('campaigns.campaign', 'ar'), 'حملة');
  // Unknown codes never leak English words into Arabic UI.
  assert.equal(approvalActionLabel('billing.invoice.void_now', 'ar'), 'إجراء');
  for (const group of Object.values(approvalLabelMaps)) {
    assert.deepEqual(Object.keys(group.ar).sort(), Object.keys(group.en).sort());
    for (const value of Object.values(group.ar)) {
      assert.match(value, /[؀-ۿ]/u);
    }
  }
});
