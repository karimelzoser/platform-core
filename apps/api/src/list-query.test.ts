import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import {
  likePattern,
  parseAssigneeFilter,
  parseEnumFilter,
  parsePagination,
  parseSearch,
  parseUuidFilter,
  phoneDigits,
} from './list-query.js';

void test('search is trimmed, blank means absent, overlong is rejected', () => {
  assert.equal(parseSearch(undefined), undefined);
  assert.equal(parseSearch('   '), undefined);
  assert.equal(parseSearch('  Mona  '), 'Mona');
  assert.throws(() => parseSearch('x'.repeat(201)), BadRequestException);
});

void test('like pattern escapes wildcards so search cannot widen matches', () => {
  assert.equal(likePattern('50%_off\\now'), '%50\\%\\_off\\\\now%');
  assert.equal(likePattern('mona'), '%mona%');
});

void test('phone digits only for phone-like searches', () => {
  assert.equal(phoneDigits('+20 (100) 123-4567'), '201001234567');
  assert.equal(phoneDigits('0100 123 4567'), '01001234567');
  assert.equal(phoneDigits('mona 0100'), undefined);
  assert.equal(phoneDigits('123'), undefined);
});

void test('enum, uuid and assignee filters are allowlisted', () => {
  assert.equal(parseEnumFilter(undefined, ['OPEN', 'CLOSED'], 'status'), undefined);
  assert.equal(parseEnumFilter('OPEN', ['OPEN', 'CLOSED'], 'status'), 'OPEN');
  assert.throws(() => parseEnumFilter('open', ['OPEN', 'CLOSED'], 'status'), BadRequestException);
  assert.throws(() => parseEnumFilter("OPEN' or '1'='1", ['OPEN'], 'status'), BadRequestException);

  const uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  assert.equal(parseUuidFilter(uuid, 'tagId'), uuid);
  assert.throws(() => parseUuidFilter('not-a-uuid', 'tagId'), BadRequestException);

  assert.equal(parseAssigneeFilter('unassigned'), 'unassigned');
  assert.equal(parseAssigneeFilter(uuid), uuid);
  assert.throws(() => parseAssigneeFilter('me'), BadRequestException);
});

void test('pagination bounds are explicit, never silently clamped', () => {
  assert.deepEqual(parsePagination(undefined, undefined), { limit: 25, offset: 0 });
  assert.deepEqual(parsePagination('100', '100000'), { limit: 100, offset: 100000 });
  assert.throws(() => parsePagination('0', undefined), BadRequestException);
  assert.throws(() => parsePagination('101', undefined), BadRequestException);
  assert.throws(() => parsePagination('10.5', undefined), BadRequestException);
  assert.throws(() => parsePagination('-1', undefined), BadRequestException);
  assert.throws(() => parsePagination(undefined, '100001'), BadRequestException);
  assert.throws(() => parsePagination('abc', undefined), BadRequestException);
});
