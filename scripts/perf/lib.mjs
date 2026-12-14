/**
 * Perf harness primitives (queue item 21). Plain Node, no dependencies:
 * the harness must run anywhere the repo runs, including a disposable
 * staging stack, without installing a load-testing tool.
 */

export function percentile(sortedSamples, fraction) {
  if (sortedSamples.length === 0) return Number.NaN;
  const index = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil(fraction * sortedSamples.length) - 1),
  );
  return sortedSamples[index];
}

export function summarize(samplesMs, elapsedMs, errors) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mean =
    sorted.length === 0
      ? Number.NaN
      : sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return {
    iterations: sorted.length,
    errors,
    throughputPerSecond: elapsedMs > 0 ? (sorted.length / elapsedMs) * 1000 : Number.NaN,
    meanMs: mean,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    minMs: sorted[0] ?? Number.NaN,
    maxMs: sorted[sorted.length - 1] ?? Number.NaN,
  };
}

/**
 * Runs `fn(iteration)` with bounded concurrency. Either a fixed
 * iteration count or a duration (soak) — duration wins when set.
 * Errors are counted, never swallowed silently: they land in the
 * summary and the caller decides the exit code.
 */
export async function runScenario({
  name,
  iterations = 100,
  concurrency = 1,
  warmup = 5,
  durationMs,
  fn,
}) {
  for (let index = 0; index < warmup; index += 1) await fn(-1);
  const samples = [];
  let errors = 0;
  let next = 0;
  const startedAt = performance.now();
  const deadline = durationMs ? startedAt + durationMs : Number.POSITIVE_INFINITY;
  async function worker() {
    for (;;) {
      if (durationMs) {
        if (performance.now() >= deadline) return;
      } else if (next >= iterations) return;
      const iteration = next;
      next += 1;
      const start = performance.now();
      try {
        await fn(iteration);
        samples.push(performance.now() - start);
      } catch {
        errors += 1;
        samples.push(performance.now() - start);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  return { name, ...summarize(samples, performance.now() - startedAt, errors) };
}

/** Deterministic PRNG so seed data and baselines are reproducible. */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Load tests must never point at production. Only loopback/private
 * targets are allowed unless the operator explicitly passes
 * --allow-remote for a disposable staging stack they own; known
 * production hostnames are refused even then.
 */
export function assertSafeTarget(rawUrl, { allowRemote = false } = {}) {
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  if (host === 'aipreneura.com' || host.endsWith('.aipreneura.com'))
    throw new Error(`Refusing to load-test production host ${host}`);
  const isLoopback = host === 'localhost' || host === '::1' || host.startsWith('127.');
  const isPrivate =
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    !host.includes('.');
  if (!isLoopback && !isPrivate && !allowRemote)
    throw new Error(
      `Refusing non-local target ${host}: pass --allow-remote only for a disposable staging stack you own, never production`,
    );
  return url;
}

export function formatSummary(result) {
  const round = (value) => (Number.isFinite(value) ? value.toFixed(2) : 'n/a');
  return [
    result.name.padEnd(28),
    `n=${String(result.iterations).padStart(6)}`,
    `err=${String(result.errors)}`,
    `thr=${round(result.throughputPerSecond)}/s`,
    `p50=${round(result.p50Ms)}ms`,
    `p95=${round(result.p95Ms)}ms`,
    `p99=${round(result.p99Ms)}ms`,
    `max=${round(result.maxMs)}ms`,
  ].join('  ');
}
