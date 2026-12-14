import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assigneeParam,
  enumParam,
  listPageHref,
  safeOffset,
  searchParam,
  showingLabel,
  uuidParam,
} from './list-page.js';

void test('list params are allowlisted before reaching the API', () => {
  assert.equal(enumParam('OPEN', ['OPEN', 'CLOSED']), 'OPEN');
  assert.equal(enumParam('open', ['OPEN', 'CLOSED']), undefined);
  assert.equal(enumParam(undefined, ['OPEN']), undefined);
  assert.equal(
    uuidParam('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  );
  assert.equal(uuidParam('nope'), undefined);
  assert.equal(assigneeParam('unassigned'), 'unassigned');
  assert.equal(assigneeParam('me'), undefined);
  assert.equal(searchParam('  Mona  '), 'Mona');
  assert.equal(searchParam('x'.repeat(300)).length, 200);
  assert.equal(safeOffset('50'), 50);
  assert.equal(safeOffset('-1'), 0);
  assert.equal(safeOffset('100001'), 0);
  assert.equal(safeOffset('abc'), 0);
});

void test('pagination href keeps filters and drops empty values', () => {
  assert.equal(
    listPageHref('/inbox', { search: 'mona', status: 'OPEN', channel: undefined }, 50),
    '/inbox?search=mona&status=OPEN&offset=50',
  );
  assert.equal(listPageHref('/inbox', { search: '' }, 0), '/inbox');
});

void test('showing label makes truncation explicit', () => {
  assert.equal(showingLabel(0, 25, 137), 'Showing 1–25 of 137');
  assert.equal(showingLabel(125, 12, 137), 'Showing 126–137 of 137');
  assert.equal(showingLabel(0, 0, 0), 'No results');
  assert.equal(showingLabel(200, 0, 137), '137 results — this page is empty');
});

void test('showing label is Arabic in the ar locale', () => {
  assert.equal(showingLabel(0, 25, 137, 'ar'), 'عرض 1–25 من 137');
  assert.equal(showingLabel(0, 0, 0, 'ar'), 'لا توجد نتائج');
  assert.equal(showingLabel(200, 0, 1, 'ar'), 'نتيجة واحدة — هذه الصفحة فارغة');
});
