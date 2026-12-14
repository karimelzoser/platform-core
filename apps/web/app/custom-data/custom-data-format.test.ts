import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fieldTypeLabel, formatValue, slugifyKey } from './custom-data-format';

void describe('custom data format', () => {
  void it('slugifies labels into valid keys', () => {
    assert.equal(slugifyKey('Site Visit!'), 'site_visit');
    assert.equal(slugifyKey('  Code  '), 'code');
    assert.equal(slugifyKey('123 go'), 'f_123_go');
    assert.equal(slugifyKey('زيارة'), 'item');
  });

  void it('labels field types in the active language', () => {
    assert.equal(fieldTypeLabel('en', 'text'), 'Text');
    assert.equal(fieldTypeLabel('en', 'relation'), 'Link to a record');
    assert.equal(fieldTypeLabel('ar', 'text'), 'نص');
    assert.equal(fieldTypeLabel('en', 'other'), 'Other');
  });

  void it('formats values for the records table', () => {
    assert.equal(formatValue('en', undefined), '—');
    assert.equal(formatValue('en', true), 'Yes');
    assert.equal(formatValue('en', false), 'No');
    assert.equal(formatValue('ar', true), 'نعم');
    assert.equal(formatValue('en', 3), '3');
    assert.equal(formatValue('en', 'new'), 'new');
  });
});
