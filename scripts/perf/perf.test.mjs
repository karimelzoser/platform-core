import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSafeTarget, percentile, runScenario, summarize } from './lib.mjs';
import { SCALE_PRESETS, datasetManifest, generateDataset } from './seed.mjs';

test('percentiles and summary math', () => {
  const samples = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(percentile(samples, 0.5), 50);
  assert.equal(percentile(samples, 0.95), 95);
  assert.equal(percentile(samples, 0.99), 99);
  const summary = summarize(samples, 1000, 2);
  assert.equal(summary.iterations, 100);
  assert.equal(summary.errors, 2);
  assert.equal(summary.throughputPerSecond, 100);
  assert.equal(summary.maxMs, 100);
});

test('runScenario counts errors instead of swallowing them', async () => {
  let calls = 0;
  const result = await runScenario({
    name: 'smoke',
    iterations: 10,
    warmup: 0,
    fn: () => {
      calls += 1;
      if (calls % 3 === 0) throw new Error('boom');
    },
  });
  assert.equal(result.iterations, 10);
  assert.equal(result.errors, 3);
});

test('seed generator is deterministic and honours the stated scale', () => {
  const first = generateDataset(SCALE_PRESETS.small, 7);
  const second = generateDataset(SCALE_PRESETS.small, 7);
  assert.deepEqual(datasetManifest(first), {
    seed: 7,
    tenants: 2,
    customers: 2_000,
    conversations: 1_000,
    tickets: 400,
    campaignRecipients: 1_000,
  });
  assert.equal(
    first.tenants[0].customers[0].displayName,
    second.tenants[0].customers[0].displayName,
  );
  assert.notEqual(
    generateDataset(SCALE_PRESETS.small, 8).tenants[0].customers[0].phone,
    first.tenants[0].customers[0].phone,
  );
});

test('load targets: production refused, local allowed, remote needs opt-in', () => {
  assert.throws(() => assertSafeTarget('https://askagent.aipreneura.com'), /production/);
  assert.throws(
    () => assertSafeTarget('https://aipreneura.com', { allowRemote: true }),
    /production/,
  );
  assert.throws(() => assertSafeTarget('https://staging.example.com'), /--allow-remote/);
  assert.equal(assertSafeTarget('http://localhost:3001').hostname, 'localhost');
  assert.equal(assertSafeTarget('http://192.168.1.20:3001').hostname, '192.168.1.20');
  assert.equal(
    assertSafeTarget('https://staging.example.com', { allowRemote: true }).hostname,
    'staging.example.com',
  );
});
