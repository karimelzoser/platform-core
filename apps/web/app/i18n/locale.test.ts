import assert from 'node:assert/strict';
import test from 'node:test';
import {
  directionFor,
  formatDate,
  formatDateTime,
  formatMoneyMinor,
  formatNumber,
  localeFromAcceptLanguage,
  resolveLocale,
  toLocale,
} from './locale.js';

void test('toLocale normalises stored preferences and rejects unsupported ones', () => {
  assert.equal(toLocale('ar'), 'ar');
  assert.equal(toLocale('ar-EG'), 'ar');
  assert.equal(toLocale('en_US'), 'en');
  assert.equal(toLocale('fr'), undefined);
  assert.equal(toLocale(''), undefined);
  assert.equal(toLocale(null), undefined);
});

void test('resolveLocale order: cookie, then profile, then browser, then English', () => {
  assert.equal(resolveLocale({ cookie: 'en', profile: 'ar', acceptLanguage: 'ar' }), 'en');
  assert.equal(resolveLocale({ cookie: null, profile: 'ar-EG', acceptLanguage: 'en' }), 'ar');
  assert.equal(
    resolveLocale({ cookie: 'fr', profile: null, acceptLanguage: 'ar-EG,ar;q=0.9' }),
    'ar',
  );
  assert.equal(resolveLocale({}), 'en');
});

void test('Accept-Language honours quality order and skips unsupported languages', () => {
  assert.equal(localeFromAcceptLanguage('fr-FR,ar;q=0.8,en;q=0.5'), 'ar');
  assert.equal(localeFromAcceptLanguage('en;q=0.5,ar;q=0.9'), 'ar');
  assert.equal(localeFromAcceptLanguage('fr,de'), undefined);
  assert.equal(localeFromAcceptLanguage(null), undefined);
});

void test('direction follows locale', () => {
  assert.equal(directionFor('ar'), 'rtl');
  assert.equal(directionFor('en'), 'ltr');
});

void test('numbers, dates and money format per locale', () => {
  assert.equal(formatNumber('en', 1234567), '1,234,567');
  // Arabic (Egypt) with Latin digits: grouping separator differs, digits stay 0-9.
  assert.match(formatNumber('ar', 1234567), /1.*234.*567/u);
  assert.doesNotMatch(formatNumber('ar', 123), /[٠-٩]/u);

  const date = new Date('2026-12-14T10:30:00Z');
  assert.match(formatDate('en', date), /Dec/u);
  assert.match(formatDate('ar', date), /ديسمبر/u);
  assert.notEqual(formatDateTime('ar', date), formatDateTime('en', date));
  assert.equal(formatDate('en', 'not-a-date'), '—');

  assert.match(formatMoneyMinor('en', 12345, 'EGP'), /123\.45/u);
  assert.match(formatMoneyMinor('ar', 12345, 'EGP'), /123\.45/u);
  assert.match(formatMoneyMinor('en', 100, 'XXX'), /1/u);
});
