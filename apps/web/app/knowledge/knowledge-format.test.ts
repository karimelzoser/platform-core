import assert from 'node:assert/strict';
import test from 'node:test';
import { citationLabel, embeddingLabel, freshnessLabel, scopeLabel } from './knowledge-format.js';

void test('knowledge labels use plain words for access scopes', () => {
  assert.equal(scopeLabel('en', 'members'), 'All team members');
  assert.equal(scopeLabel('en', 'managers'), 'Managers only');
  assert.equal(scopeLabel('en', 'admins'), 'Admins only');
  assert.equal(scopeLabel('ar', 'managers'), 'المديرون فقط');
});

void test('citation label carries document, version, part and match', () => {
  assert.equal(
    citationLabel('en', {
      documentTitle: 'Shipping policy',
      documentVersion: 2,
      chunkIndex: 0,
      score: 0.876,
    }),
    'Shipping policy · version 2 · part 1 · match 88%',
  );
});

void test('freshness is shown in plain words', () => {
  const now = new Date('2026-12-14T12:00:00.000Z');
  assert.equal(freshnessLabel('en', '2026-12-14T01:00:00.000Z', now), 'Updated today');
  assert.equal(freshnessLabel('en', '2026-12-04T12:00:00.000Z', now), 'Updated 10 days ago');
  assert.equal(freshnessLabel('en', '2026-10-14T12:00:00.000Z', now), 'Updated 2 months ago');
  assert.equal(freshnessLabel('ar', '2026-12-14T01:00:00.000Z', now), 'تم التحديث اليوم');
});

void test('fake embedder and keyword-only mode are never presented as a real provider', () => {
  assert.match(
    embeddingLabel('en', { configured: false, modelId: null, fake: false }),
    /Keyword search only/u,
  );
  assert.match(
    embeddingLabel('en', { configured: true, modelId: 'fake-embedder-v1', fake: true }),
    /fake.*not a real provider/u,
  );
});
