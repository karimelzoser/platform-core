import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertAddFieldAllowed,
  CustomDataError,
  normalizeField,
  normalizeObjectTypeInput,
  parseRecordFilters,
  uniqueKeyFor,
  validateRecordValues,
  type StoredField,
} from './core.js';

function stored(partial: Partial<StoredField> & Pick<StoredField, 'key' | 'type'>): StoredField {
  return {
    id: `field-${partial.key}`,
    label: partial.key,
    required: false,
    unique: false,
    searchable: false,
    options: null,
    relationTarget: null,
    maxLength: partial.type === 'text' ? 2000 : null,
    min: null,
    max: null,
    status: 'active',
    position: 0,
    ...partial,
  };
}

const FIELDS: StoredField[] = [
  stored({ key: 'name', type: 'text', required: true, searchable: true }),
  stored({ key: 'code', type: 'text', unique: true, searchable: true }),
  stored({ key: 'qty', type: 'number', min: 0, max: 100, searchable: true }),
  stored({ key: 'active', type: 'boolean' }),
  stored({ key: 'due', type: 'date', searchable: true }),
  stored({ key: 'stage', type: 'select', options: ['new', 'done'], searchable: true }),
  stored({ key: 'customer', type: 'relation', relationTarget: 'customer', searchable: true }),
  stored({ key: 'legacy', type: 'text', status: 'deprecated' }),
];

const CUSTOMER_ID = 'aaaaaaaa-0000-0000-0000-0000000000aa';

void describe('custom data schema validation', () => {
  void it('normalizes a valid object type and makes unique fields searchable', () => {
    const normalized = normalizeObjectTypeInput({
      key: 'site_visit',
      name: 'Site visit',
      fields: [
        { key: 'code', label: 'Code', type: 'text', unique: true },
        { key: 'stage', label: 'Stage', type: 'select', options: ['new', 'done'] },
      ],
    });
    assert.equal(normalized.fields[0]?.searchable, true);
    assert.deepEqual(normalized.fields[1]?.options, ['new', 'done']);
  });

  void it('rejects bad keys, reserved keys, duplicate keys and empty field lists', () => {
    assert.throws(
      () => normalizeField({ key: 'Bad Key', label: 'x', type: 'text' }),
      CustomDataError,
    );
    assert.throws(() => normalizeField({ key: 'status', label: 'x', type: 'text' }), /reserved/);
    assert.throws(
      () =>
        normalizeObjectTypeInput({
          key: 'thing',
          name: 'Thing',
          fields: [
            { key: 'a', label: 'A', type: 'text' },
            { key: 'a', label: 'A again', type: 'number' },
          ],
        }),
      /used twice/,
    );
    assert.throws(
      () => normalizeObjectTypeInput({ key: 'thing', name: 'Thing', fields: [] }),
      /1-50 fields/,
    );
  });

  void it('rejects type-inappropriate options (bad types)', () => {
    assert.throws(
      () => normalizeField({ key: 'flag', label: 'Flag', type: 'boolean', unique: true }),
      /cannot be unique/,
    );
    assert.throws(
      () => normalizeField({ key: 'stage', label: 'Stage', type: 'select', options: ['only'] }),
      /2-100 choices/,
    );
    assert.throws(
      () => normalizeField({ key: 'stage', label: 'Stage', type: 'select', options: ['a', 'a'] }),
      /must not repeat/,
    );
    assert.throws(
      () => normalizeField({ key: 'name', label: 'Name', type: 'text', options: ['a', 'b'] }),
      /only apply to a choice field/,
    );
    assert.throws(
      () => normalizeField({ key: 'owner', label: 'Owner', type: 'relation' }),
      /must say what it links to/,
    );
    assert.throws(
      () => normalizeField({ key: 'qty', label: 'Qty', type: 'number', min: 10, max: 1 }),
      /minimum cannot be above/,
    );
    assert.throws(
      () =>
        normalizeField({
          key: 'name',
          label: 'Name',
          type: 'text',
          relationTarget: 'customer',
        }),
      /only applies to a link field/,
    );
  });

  void it('widening: required field cannot be added once records exist; keys never reuse', () => {
    const required = normalizeField({ key: 'extra', label: 'Extra', type: 'text', required: true });
    assert.throws(() => {
      assertAddFieldAllowed(FIELDS, required, 3);
    }, /already has records/);
    assert.doesNotThrow(() => {
      assertAddFieldAllowed(FIELDS, required, 0);
    });
    const optional = normalizeField({ key: 'extra', label: 'Extra', type: 'text' });
    assert.doesNotThrow(() => {
      assertAddFieldAllowed(FIELDS, optional, 3);
    });
    const reused = normalizeField({ key: 'legacy', label: 'Legacy', type: 'number' });
    assert.throws(() => {
      assertAddFieldAllowed(FIELDS, reused, 0);
    }, /already exists/);
  });
});

void describe('custom data record values', () => {
  void it('accepts a full valid record and normalizes values', () => {
    const values = validateRecordValues(
      FIELDS,
      {
        name: '  Visit  ',
        code: 'V-1',
        qty: 3,
        active: true,
        due: '2026-12-14',
        stage: 'new',
        customer: CUSTOMER_ID.toUpperCase(),
      },
      { partial: false },
    );
    assert.equal(values.get('name'), 'Visit');
    assert.equal(values.get('customer'), CUSTOMER_ID);
  });

  void it('rejects unknown fields, deprecated fields and missing required fields', () => {
    assert.throws(
      () => validateRecordValues(FIELDS, { name: 'x', nope: 1 }, { partial: false }),
      /Unknown field "nope"/,
    );
    assert.throws(
      () => validateRecordValues(FIELDS, { name: 'x', legacy: 'y' }, { partial: false }),
      /deprecated/,
    );
    assert.throws(() => validateRecordValues(FIELDS, {}, { partial: false }), /"name" is required/);
    assert.throws(
      () => validateRecordValues(FIELDS, { name: null }, { partial: true }),
      /"name" is required/,
    );
  });

  void it('rejects wrong-typed values for every field type', () => {
    const bad: Record<string, unknown>[] = [
      { name: 42 },
      { name: 'x', qty: '3' },
      { name: 'x', qty: 101 },
      { name: 'x', qty: Number.NaN },
      { name: 'x', active: 'yes' },
      { name: 'x', due: '2026-02-30' },
      { name: 'x', due: '14/12/2026' },
      { name: 'x', stage: 'other' },
      { name: 'x', customer: 'not-a-uuid' },
    ];
    for (const values of bad)
      assert.throws(
        () => validateRecordValues(FIELDS, values, { partial: false }),
        CustomDataError,
      );
  });

  void it('partial update may clear an optional field with null', () => {
    const values = validateRecordValues(FIELDS, { qty: null }, { partial: true });
    assert.equal(values.get('qty'), null);
  });

  void it('unique keys collide across numeric spellings and differ across types', () => {
    const qty = FIELDS[2] as StoredField;
    assert.equal(uniqueKeyFor(qty, 1), uniqueKeyFor(qty, 1.0));
    assert.notEqual(uniqueKeyFor(qty, 1), uniqueKeyFor(FIELDS[1] as StoredField, '1'));
  });
});

void describe('custom data record filters', () => {
  void it('coerces declared searchable filters per type', () => {
    const filters = parseRecordFilters(FIELDS, {
      'filter.stage': 'new',
      'filter.qty': '3.5',
      'filter.due': '2026-12-14',
      'filter.customer': CUSTOMER_ID,
      limit: '25',
    });
    assert.deepEqual(
      filters.map((filter) => [filter.field.key, filter.value]),
      [
        ['stage', 'new'],
        ['qty', 3.5],
        ['due', '2026-12-14'],
        ['customer', CUSTOMER_ID],
      ],
    );
  });

  void it('rejects unknown, deprecated, non-searchable and ill-typed filters', () => {
    assert.throws(() => parseRecordFilters(FIELDS, { 'filter.nope': 'x' }), /Unknown filter/);
    assert.throws(() => parseRecordFilters(FIELDS, { 'filter.legacy': 'x' }), /deprecated/);
    assert.throws(() => parseRecordFilters(FIELDS, { 'filter.active': 'true' }), /not searchable/);
    assert.throws(() => parseRecordFilters(FIELDS, { 'filter.qty': 'abc' }), /must be a number/);
    assert.throws(() => parseRecordFilters(FIELDS, { 'filter.stage': 'other' }), /must be one of/);
    assert.throws(
      () => parseRecordFilters(FIELDS, { 'filter.due': '2026-13-01' }),
      /must be a date/,
    );
  });
});
