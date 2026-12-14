# Perf / load harness (queue item 21)

Plain Node, no new dependencies. Two modes:

## In-process (default)

```sh
node scripts/perf/run.mjs --scale=medium --iterations=50
node scripts/perf/run.mjs --scale=large --iterations=20 --json
```

Measures the JS-side cost of the real hot-path code (analytics
summarisation over all metric definitions, campaign eligibility +
recipient keys + snapshot hash, inbox ordering/paging, customer
search scan, per-request observability) over deterministic seed data
(`seed.mjs`, fixed PRNG seed, stated scales: small / medium / large).
Requires the workspace packages to be built (`pnpm build`).

**These numbers are a floor, not production latency.** There is no
database, network or provider in this mode. Every output line says
so; keep that label attached wherever numbers are quoted.

## HTTP against a disposable stack

```sh
PERF_AUTH_TOKEN=… PERF_TENANT_ID=… \
  node scripts/perf/run.mjs --mode=http --base-url=http://localhost:3001 \
  --iterations=200 --concurrency=10
node scripts/perf/run.mjs --mode=http --base-url=http://localhost:3001 \
  --duration-seconds=600 --concurrency=5   # soak
```

Read-only scenarios (inbox list, customers search, analytics
overview/definitions). Seed the stack first through the platform's
own onboarding/fixtures so RLS, consent and audit data are real; this
harness never writes seed rows directly and never runs mutating
command/campaign scenarios over HTTP.

Safety: production hostnames (`*.aipreneura.com`) are always refused;
non-local targets require `--allow-remote` and must be a disposable
staging stack you own. **Never load-test the production VPS.**

## Scenario coverage vs the queue item

- normal / peak: `--concurrency` + `--iterations` in HTTP mode.
- burst: short duration, high concurrency.
- soak: `--duration-seconds` (e.g. 600+).
- provider slowdown / restart / saturation / backpressure: these are
  properties of the worker/queue design (bounded claim batches,
  leases, per-campaign rate limits — docs/CAPACITY.md). Exercising
  them needs a disposable stack with a controllable fake provider and
  process kills mid-run; that evidence is still owed and is not
  claimed by this harness.

Smoke tests: `node --test scripts/perf/perf.test.mjs`
(`pnpm perf:smoke`).
