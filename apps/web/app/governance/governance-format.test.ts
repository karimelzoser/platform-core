import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { categoryLabel, policyStateLabel, retentionLabel, totalCounts } from './governance-format';

void describe('governance format', () => {
  void it('labels categories and retention classes in plain words, both locales', () => {
    assert.equal(categoryLabel('en', 'pii'), 'Personal data');
    assert.equal(categoryLabel('ar', 'pii'), 'بيانات شخصية');
    assert.equal(categoryLabel('en', 'financial'), 'Money');
    assert.equal(retentionLabel('en', 'keep'), 'Kept — no automatic deletion');
    assert.equal(retentionLabel('ar', 'audit'), 'سجل التدقيق');
  });

  void it('default policy state is keep forever', () => {
    assert.equal(policyStateLabel('en', false, null), 'Keep forever');
    assert.match(policyStateLabel('en', true, 90), /Delete after 90 days/u);
    assert.match(policyStateLabel('ar', true, 90), /الحذف بعد 90 يوم/u);
  });

  void it('totals export/erasure counts', () => {
    assert.equal(totalCounts({ messages: 3, orders: 2 }), 5);
    assert.equal(totalCounts({}), 0);
  });
});
