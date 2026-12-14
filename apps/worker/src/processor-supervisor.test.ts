import assert from 'node:assert/strict';
import test from 'node:test';
import { ProcessorSupervisor } from './processor-supervisor.js';

void test('one failing processor never blocks or kills the others', async () => {
  const logs: Array<Record<string, unknown>> = [];
  const supervisor = new ProcessorSupervisor((event) => logs.push(event));
  let healthyRuns = 0;
  supervisor.register({
    name: 'broken',
    run: () => Promise.reject(new Error('database unavailable')),
  });
  supervisor.register({
    name: 'healthy',
    run: () => {
      healthyRuns += 1;
      return Promise.resolve(3);
    },
  });
  const processed = await supervisor.runOnce(1_000);
  assert.equal(processed, 3);
  assert.equal(healthyRuns, 1);
  assert.ok(supervisor.degraded());
  const [broken, healthy] = supervisor.snapshot();
  assert.equal(broken?.consecutiveFailures, 1);
  assert.equal(broken.lastError, 'database unavailable');
  assert.equal(healthy?.totalProcessed, 3);
  assert.equal(logs[0]?.event, 'worker_processor_failed');
  assert.equal(logs[0]?.processor, 'broken');
});

void test('failing processor backs off exponentially and recovers', async () => {
  const supervisor = new ProcessorSupervisor(() => undefined);
  let attempts = 0;
  supervisor.register({
    name: 'flaky',
    run: () => {
      attempts += 1;
      return attempts < 3 ? Promise.reject(new Error('down')) : Promise.resolve(1);
    },
  });
  await supervisor.runOnce(0);
  await supervisor.runOnce(500); // inside 1s backoff: skipped
  assert.equal(attempts, 1);
  await supervisor.runOnce(1_000); // retry, fails, 2s backoff
  assert.equal(attempts, 2);
  await supervisor.runOnce(2_999);
  assert.equal(attempts, 2);
  const processed = await supervisor.runOnce(3_000);
  assert.equal(processed, 1);
  assert.ok(!supervisor.degraded());
  const [state] = supervisor.snapshot();
  assert.equal(state?.failures, 2);
  assert.equal(state.consecutiveFailures, 0);
  assert.ok(state.lastSuccessAt);
});

void test('interval processors run at most once per interval', async () => {
  const supervisor = new ProcessorSupervisor(() => undefined);
  let runs = 0;
  supervisor.register({
    name: 'sla',
    intervalMs: 60_000,
    run: () => {
      runs += 1;
      return Promise.resolve(0);
    },
  });
  await supervisor.runOnce(0);
  await supervisor.runOnce(30_000);
  await supervisor.runOnce(60_000);
  assert.equal(runs, 2);
});

void test('duplicate processor names are rejected', () => {
  const supervisor = new ProcessorSupervisor(() => undefined);
  supervisor.register({ name: 'a', run: () => Promise.resolve(0) });
  assert.throws(() => {
    supervisor.register({ name: 'a', run: () => Promise.resolve(0) });
  }, /Duplicate processor/);
});
