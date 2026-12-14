import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customerExportCsv,
  customerSearchPattern,
  normalizeContactPoint,
  normalizeCustomerListQuery,
} from './index.js';

void test('customer contact normalization canonicalizes email and E.164 phone identities', () => {
  assert.equal(
    normalizeContactPoint({
      channel: 'EMAIL',
      value: ' Ada@Example.COM ',
      isPrimary: true,
      isVerified: false,
    }).normalizedValue,
    'ada@example.com',
  );
  assert.equal(
    normalizeContactPoint({
      channel: 'PHONE',
      value: '+20 (10) 1234-5678',
      isPrimary: false,
      isVerified: true,
    }).normalizedValue,
    '+201012345678',
  );
  assert.throws(
    () =>
      normalizeContactPoint({
        channel: 'WHATSAPP',
        value: '01012345678',
        isPrimary: false,
        isVerified: false,
      }),
    /E.164/,
  );
});

void test('customer CSV exports quote cells and neutralize spreadsheet formulas', () => {
  assert.equal(
    customerExportCsv([
      {
        id: 'customer-1',
        displayName: '=SUM(1,1)',
        firstName: 'Ada',
        lastName: null,
        companyName: '"Example"',
        preferredLanguage: 'en',
        timezone: 'Africa/Cairo',
        contactPoints: 'EMAIL:ada@example.test',
      },
    ]),
    'id,display_name,first_name,last_name,company_name,preferred_language,timezone,contact_points\r\n' +
      '"customer-1","\'=SUM(1,1)","Ada","","""Example""","en","Africa/Cairo","EMAIL:ada@example.test"\r\n',
  );
});

void test('customer list query bounds pagination and filters explicitly', () => {
  assert.deepEqual(normalizeCustomerListQuery(), { limit: 25, offset: 0 });
  assert.deepEqual(
    normalizeCustomerListQuery({ search: '  Mona ', status: 'ACTIVE', limit: 100, offset: 50 }),
    { search: 'Mona', status: 'ACTIVE', limit: 100, offset: 50 },
  );
  // Blank search is absent, not a match-everything pattern.
  assert.equal(normalizeCustomerListQuery({ search: '   ' }).search, undefined);
  assert.throws(() => normalizeCustomerListQuery({ limit: 0 }));
  assert.throws(() => normalizeCustomerListQuery({ limit: 101 }));
  assert.throws(() => normalizeCustomerListQuery({ offset: -1 }));
  assert.throws(() => normalizeCustomerListQuery({ offset: 100_001 }));
  assert.throws(() => normalizeCustomerListQuery({ search: 'x'.repeat(201) }));
  assert.throws(() => normalizeCustomerListQuery({ tagId: 'not-a-uuid' }));
  assert.throws(() => normalizeCustomerListQuery({ segmentId: 'not-a-uuid' }));
  // MERGED identity history is never a list filter.
  assert.throws(() => normalizeCustomerListQuery({ status: 'MERGED' as 'ACTIVE' }));
});

void test('customer search pattern escapes LIKE wildcards', () => {
  assert.equal(customerSearchPattern('50%_off'), '%50\\%\\_off%');
  assert.equal(customerSearchPattern('mona'), '%mona%');
});
