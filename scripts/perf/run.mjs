#!/usr/bin/env node
/**
 * Perf/load harness (queue item 21). See scripts/perf/README.md.
 *
 * Modes:
 *   --mode=inprocess (default)  JS-side cost of the real hot-path code
 *     (analytics summarisation, campaign eligibility/keys, inbox
 *     ordering, customer search scan, per-request observability) over
 *     deterministic seed data. No database: numbers are a floor, NOT
 *     production latency, and are labelled as such in the output.
 *   --mode=http --base-url=http://localhost:3001
 *     Read-only scenarios against a DISPOSABLE stack you seeded through
 *     the platform's own onboarding/fixtures. Auth via PERF_AUTH_TOKEN
 *     and PERF_TENANT_ID env vars (never printed). Production hosts are
 *     refused (see assertSafeTarget); mutating command/campaign
 *     scenarios are not run over HTTP by design.
 *
 * Flags: --scale=small|medium|large --iterations=N --concurrency=N
 *        --duration-seconds=N (soak) --json --allow-remote
 */
import { assertSafeTarget, formatSummary, runScenario } from './lib.mjs';
import { SCALE_PRESETS, datasetManifest, generateDataset } from './seed.mjs';

function parseArgs(argv) {
  const args = { mode: 'inprocess', scale: 'medium', iterations: 50, concurrency: 1, json: false };
  for (const entry of argv) {
    const [key, value] = entry.replace(/^--/, '').split('=');
    if (key === 'json') args.json = true;
    else if (key === 'allow-remote') args.allowRemote = true;
    else if (key === 'iterations' || key === 'concurrency' || key === 'duration-seconds')
      args[key === 'duration-seconds' ? 'durationSeconds' : key] = Number(value);
    else args[key] = value;
  }
  return args;
}

async function importBuilt(relativePath, label) {
  try {
    return await import(new URL(relativePath, import.meta.url));
  } catch {
    throw new Error(
      `Built ${label} not found (${relativePath}). Run the workspace build first (pnpm build).`,
    );
  }
}

async function inProcessScenarios(args) {
  const analytics = await importBuilt(
    '../../packages/analytics/dist/index.js',
    '@platform/analytics',
  );
  const campaigns = await importBuilt(
    '../../packages/campaigns/dist/index.js',
    '@platform/campaigns',
  );
  const observability = await importBuilt(
    '../../packages/observability/dist/index.js',
    '@platform/observability',
  );
  const dataset = generateDataset(SCALE_PRESETS[args.scale] ?? SCALE_PRESETS.medium);
  const tenant = dataset.tenants[0];
  const range = analytics.parseAnalyticsQuery({}, new Date());
  const bucketRows = Array.from({ length: 60 }, (_, index) => ({
    bucketStart: new Date(range.previousFrom.getTime() + index * 24 * 3600 * 1000),
    period: index < 30 ? 'previous' : 'current',
    valueSum: index * 3,
    sampleSize: index,
    currency: 'EGP',
  }));
  const registry = new observability.MetricsRegistry('api');
  const logger = observability.createLogger({ service: 'api', sink: () => {} });
  const tenantUuid = '11111111-1111-4111-8111-111111111111';
  const runUuid = '22222222-2222-4222-8222-222222222222';
  const common = {
    iterations: args.iterations,
    concurrency: args.concurrency,
    ...(args.durationSeconds ? { durationMs: args.durationSeconds * 1000 } : {}),
  };
  const results = [];
  results.push(
    await runScenario({
      ...common,
      name: 'inbox-list(js-only)',
      fn: () => {
        const page = [...tenant.conversations]
          .filter((conversation) => conversation.status !== 'CLOSED')
          .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
          .slice(0, 25)
          .map((conversation) => ({
            ...conversation,
            isUnread: conversation.lastInboundAt > conversation.lastOutboundAt,
          }));
        JSON.stringify({ items: page, total: tenant.conversations.length });
      },
    }),
  );
  results.push(
    await runScenario({
      ...common,
      name: 'customers-search(js-only)',
      fn: () => {
        const needle = 'hassan 42';
        tenant.customers.filter(
          (customer) =>
            customer.displayName.toLowerCase().includes(needle) || customer.phone.includes('0100'),
        );
      },
    }),
  );
  results.push(
    await runScenario({
      ...common,
      name: 'analytics-overview(js-only)',
      fn: () => {
        const metrics = analytics.METRIC_DEFINITIONS.map((definition) =>
          analytics.summarizeMetric(definition, bucketRows, range),
        );
        analytics.computeRoi({ costLines: [], outcomeLines: [], uncostedUsageRecords: 0 });
        JSON.stringify(metrics);
      },
    }),
  );
  results.push(
    await runScenario({
      ...common,
      name: 'command-overhead(js-only)',
      fn: () => {
        // Per-request observability cost every command pays: traceparent
        // parse, histogram observe, structured redacted log line.
        observability.parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
        registry.observeDurationSeconds('platform_command_duration_seconds', 0.01, { action: 'x' });
        logger.info('span_completed', { tenantId: tenantUuid, status: 'ok', durationMs: 10 });
      },
    }),
  );
  results.push(
    await runScenario({
      ...common,
      iterations: Math.min(args.iterations, 20),
      name: 'campaign-schedule(cpu)',
      fn: () => {
        const now = new Date();
        const keys = dataset.recipients.map((recipient) => {
          campaigns.evaluateCampaignEligibility({
            customerStatus: recipient.customerStatus,
            consentStatus: recipient.consentStatus,
            consentSuppressedUntil: recipient.suppressedUntil,
            campaignSuppressed: recipient.campaignSuppressed,
            hasDispatchableConversation: recipient.hasDispatchableConversation,
            now,
          });
          return campaigns.campaignRecipientKey({
            tenantId: tenantUuid,
            runId: runUuid,
            customerId: recipient.customerId,
            channel: 'WHATSAPP',
          });
        });
        campaigns.campaignAudienceSnapshotHash(keys);
      },
    }),
  );
  return { dataset: datasetManifest(dataset), results };
}

async function httpScenarios(args) {
  if (!args['base-url']) throw new Error('--mode=http requires --base-url=http://localhost:3001');
  const base = assertSafeTarget(args['base-url'], { allowRemote: args.allowRemote });
  const headers = {
    ...(process.env.PERF_AUTH_TOKEN
      ? { authorization: `Bearer ${process.env.PERF_AUTH_TOKEN}` }
      : {}),
    ...(process.env.PERF_TENANT_ID ? { 'x-tenant-id': process.env.PERF_TENANT_ID } : {}),
  };
  const paths = {
    'inbox-list(http)': '/v1/conversations?limit=25',
    'customers-search(http)': '/v1/customers?limit=25&search=hassan',
    'analytics-overview(http)': '/v1/analytics/overview',
    'analytics-definitions(http)': '/v1/analytics/definitions',
  };
  const common = {
    iterations: args.iterations,
    concurrency: args.concurrency,
    ...(args.durationSeconds ? { durationMs: args.durationSeconds * 1000 } : {}),
  };
  const results = [];
  for (const [name, path] of Object.entries(paths)) {
    results.push(
      await runScenario({
        ...common,
        name,
        fn: async () => {
          const response = await fetch(new URL(path, base), { headers });
          await response.text();
          if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
        },
      }),
    );
  }
  return { dataset: null, results };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const environment =
    args.mode === 'http'
      ? `http against disposable stack at ${args['base-url']} (operator-seeded; NOT production)`
      : `in-process JS-only on this machine (node ${process.version}); no database, NOT production latency`;
  const { dataset, results } =
    args.mode === 'http' ? await httpScenarios(args) : await inProcessScenarios(args);
  if (args.json) {
    console.log(JSON.stringify({ environment, scale: args.scale, dataset, results }, null, 2));
  } else {
    console.log(`Environment: ${environment}`);
    if (dataset) console.log(`Seed dataset: ${JSON.stringify(dataset)}`);
    for (const result of results) console.log(formatSummary(result));
  }
  if (results.some((result) => result.errors > 0)) process.exitCode = 1;
}

await main();
