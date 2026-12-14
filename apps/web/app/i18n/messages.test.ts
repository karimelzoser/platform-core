import assert from 'node:assert/strict';
import test from 'node:test';
import { ar, en, translate, translatePlural, type MessageKey } from './messages.js';

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/gu)].map((match) => match[1] as string).sort();
}

void test('Arabic catalog has exactly the English keys', () => {
  assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort());
});

void test('every Arabic string is non-empty and placeholders match English', () => {
  for (const key of Object.keys(en) as MessageKey[]) {
    assert.ok(ar[key].trim().length > 0, `empty Arabic string for ${key}`);
    // Arabic plural word-forms may omit {count} ("رسالة واحدة"), but must
    // never invent a placeholder English does not provide.
    for (const name of placeholders(ar[key])) {
      assert.ok(placeholders(en[key]).includes(name), `unknown placeholder {${name}} in ${key}`);
    }
  }
});

void test('Arabic strings are actually Arabic, not copied English', () => {
  // A few values are legitimately identical (CSV, API, brand-neutral codes).
  const identicalAllowed = new Set<MessageKey>(['enum.channel.api']);
  for (const key of Object.keys(en) as MessageKey[]) {
    if (identicalAllowed.has(key)) continue;
    assert.notEqual(ar[key], en[key], `Arabic equals English for ${key}`);
    assert.match(ar[key], /[؀-ۿ]/u, `no Arabic script in ${key}: ${ar[key]}`);
  }
});

void test('translate interpolates and locale-formats numbers', () => {
  assert.equal(
    translate('en', 'common.showing', { from: 1, to: 25, total: 137 }),
    'Showing 1–25 of 137',
  );
  assert.equal(translate('ar', 'inbox.title'), 'الوارد');
  assert.equal(translate('ar', 'common.assignedTo', { name: 'Mona' }), 'المسؤول: Mona');
});

void test('plural selection follows CLDR categories for both locales', () => {
  assert.equal(translatePlural('en', 'inbox.unreadCount', 1), '1 unread');
  assert.equal(translatePlural('en', 'inbox.unreadCount', 5), '5 unread');
  assert.equal(translatePlural('ar', 'inbox.unreadCount', 1), 'رسالة غير مقروءة واحدة');
  assert.equal(translatePlural('ar', 'inbox.unreadCount', 5), '5 غير مقروءة');
  assert.equal(
    translatePlural('ar', 'common.resultsEmptyPage', 1),
    'نتيجة واحدة — هذه الصفحة فارغة',
  );
  assert.equal(
    translatePlural('en', 'common.resultsEmptyPage', 137),
    '137 results — this page is empty',
  );
});
