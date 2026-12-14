import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { withActivitySupport } from './activity-support.js';

void test('wrapped activity returns the implementation result', async () => {
  const activity = withActivitySupport((value: number) => Promise.resolve(value * 2), {
    heartbeat: () => undefined,
  });
  assert.equal(await activity(21), 42);
});

void test('deterministic faults become non-retryable ApplicationFailures', async () => {
  const activity = withActivitySupport(
    () => Promise.reject(new Error('Campaign workflow tenant mismatch')),
    { heartbeat: () => undefined },
  );
  await assert.rejects(activity(), (error: unknown) => {
    assert.ok(error instanceof ApplicationFailure);
    assert.equal(error.type, 'WorkflowTenantMismatch');
    assert.equal(error.nonRetryable, true);
    return true;
  });
});

void test('transient faults stay retryable ApplicationFailures', async () => {
  const activity = withActivitySupport(() => Promise.reject(new Error('connection reset')), {
    heartbeat: () => undefined,
  });
  await assert.rejects(activity(), (error: unknown) => {
    assert.ok(error instanceof ApplicationFailure);
    assert.equal(error.nonRetryable, false);
    return true;
  });
});

void test('heartbeats fire while a long activity runs and stop after', async () => {
  let beats = 0;
  const activity = withActivitySupport(
    () =>
      new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve('done');
        }, 120),
      ),
    {
      heartbeatIntervalMs: 10,
      heartbeat: () => {
        beats += 1;
      },
    },
  );
  assert.equal(await activity(), 'done');
  const beatsAtCompletion = beats;
  assert.ok(beatsAtCompletion >= 2, `expected heartbeats, got ${String(beatsAtCompletion)}`);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(beats, beatsAtCompletion);
});

void test('missing activity context never fails the activity itself', async () => {
  // No injected heartbeat: Context.current() throws outside Temporal, which
  // is exactly the direct orchestrator verification call path.
  const activity = withActivitySupport(
    () =>
      new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve('ok');
        }, 25),
      ),
    { heartbeatIntervalMs: 5 },
  );
  assert.equal(await activity(), 'ok');
});
