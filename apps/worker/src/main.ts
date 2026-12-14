import { connect } from 'nats';
import {
  assertRuntimeDatabaseRole,
  createDatabase,
  destroyDatabase,
  sql,
} from '@platform/database';
import { describeError, evaluateReadiness, metricsAccessAllowed } from '@platform/observability';
import { rename, writeFile } from 'node:fs/promises';
import {
  logStructuredEvent,
  renderWorkerMetrics,
  workerLogger,
  workerMetrics,
} from './observability.js';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { loadWorkerConfig } from './config.js';
import { createRuntimeConnectorRegistry } from './connector-registry.js';
import { MessagingWebhookProcessor } from './messaging-webhook-processor.js';
import { IntegrationSyncProcessor } from './integration-sync-processor.js';
import { CommerceSyncApplier } from './commerce-sync-applier.js';
import { OutboundMessageProcessor } from './outbound-message-processor.js';
import { OutboxPublisher } from './outbox-publisher.js';
import { ProviderActionProcessor } from './provider-action-processor.js';
import { TicketSlaProcessor } from './ticket-sla-processor.js';
import { AutomationProcessor, startAutomationConsumer } from './automation-processor.js';
import {
  OperatorChannelIntake,
  startOperatorChannelConsumer,
} from './operator-channel-consumer.js';
import { WebhookSubscriptionProcessor } from './webhook-subscription-processor.js';
import { DeveloperWebhookProcessor } from './developer-webhook-processor.js';
import { GovernanceRetentionProcessor } from './governance-retention-processor.js';
import { startCampaignOrchestrator } from './campaigns-orchestrator.js';
import { startRecoveryOrchestrator } from './recovery-orchestrator.js';
import { ProcessorSupervisor } from './processor-supervisor.js';

async function main(): Promise<void> {
  const environment = loadWorkerConfig();
  const connectors = createRuntimeConnectorRegistry(environment);
  const db = createDatabase(environment.DATABASE_URL, {
    maxConnections: environment.DATABASE_POOL_MAX,
  });
  // Fail closed in production if DATABASE_URL points at a role that can
  // bypass row-level security (BYPASSRLS, superuser, or table owner).
  const roleViolations = await assertRuntimeDatabaseRole(db, {
    enforce: environment.APP_ENV === 'production',
  });
  if (roleViolations.length > 0) {
    workerLogger.warn('runtime_database_role_unsafe_outside_production', {
      violations: roleViolations,
    });
  }
  // nats.js 2.29 misparses credentialed URLs (user:pass@host looks like an
  // IPv6 literal to its server parser), so pass credentials as options.
  const natsUrl = new URL(environment.NATS_URL);
  const nats = await connect({
    servers: natsUrl.host,
    name: 'platform-worker',
    ...(natsUrl.username
      ? {
          user: decodeURIComponent(natsUrl.username),
          pass: decodeURIComponent(natsUrl.password),
        }
      : {}),
  });
  const publisher = new OutboxPublisher(db, nats, `${hostname()}-${String(process.pid)}`);
  const workerId = `${hostname()}-${String(process.pid)}`;
  const webhookProcessor = new MessagingWebhookProcessor(db, connectors, workerId);
  const outboundMessageProcessor = new OutboundMessageProcessor(db, connectors, workerId);
  const integrationSyncProcessor = new IntegrationSyncProcessor(db, connectors, workerId);
  const commerceSyncApplier = new CommerceSyncApplier(db, workerId);
  const webhookSubscriptionProcessor = new WebhookSubscriptionProcessor(db, connectors, workerId);
  const providerActionProcessor = new ProviderActionProcessor(db, connectors, workerId);
  const ticketSlaProcessor = new TicketSlaProcessor(db);
  const developerWebhookProcessor = new DeveloperWebhookProcessor(db, workerId);
  const governanceRetentionProcessor = new GovernanceRetentionProcessor(db);
  const automationProcessor = new AutomationProcessor(db, workerId, environment.OPA_URL);
  await publisher.ensureEventStream();
  // Orchestrator start failures are isolated per family (audit P1-7): one
  // family's Temporal/NATS setup fault must not kill the polling processors
  // or the other family. The health endpoint reports not_ready instead, so
  // the failure is visible to supervision rather than a silent crash loop.
  const startOrchestrator = async <T extends { ready(): boolean; close(): Promise<void> }>(
    family: string,
    start: () => Promise<T>,
  ): Promise<T | undefined> => {
    if (!environment.TEMPORAL_ADDRESS) return undefined;
    try {
      return await start();
    } catch (error) {
      workerLogger.error('orchestrator_start_failed', { family, ...describeError(error) });
      return undefined;
    }
  };
  const orchestratorOptions = {
    database: db,
    nats,
    address: environment.TEMPORAL_ADDRESS ?? '',
    namespace: environment.TEMPORAL_NAMESPACE,
    opaUrl: environment.OPA_URL,
  };
  const recoveryOrchestrator = await startOrchestrator('recovery', () =>
    startRecoveryOrchestrator(orchestratorOptions),
  );
  const campaignOrchestrator = await startOrchestrator('campaigns', () =>
    startCampaignOrchestrator(orchestratorOptions),
  );
  const operatorChannelConsumer = await (async () => {
    try {
      return await startOperatorChannelConsumer({
        intake: new OperatorChannelIntake(db),
        nats,
      });
    } catch (error) {
      workerLogger.error('operator_channel_consumer_start_failed', describeError(error));
      return undefined;
    }
  })();
  const automationConsumer = await (async () => {
    try {
      return await startAutomationConsumer({ processor: automationProcessor, nats });
    } catch (error) {
      workerLogger.error('automation_consumer_start_failed', describeError(error));
      return undefined;
    }
  })();
  const temporalConfigured = Boolean(environment.TEMPORAL_ADDRESS);
  const supervisor = new ProcessorSupervisor(logStructuredEvent, (run) => {
    workerMetrics.increment('platform_worker_processor_runs_total', {
      processor: run.processor,
      status: run.status,
    });
    workerMetrics.observeDurationSeconds(
      'platform_worker_processor_duration_seconds',
      run.durationMs / 1000,
      { processor: run.processor, status: run.status },
    );
    // Batch span timing at debug: processors poll constantly, so info
    // would drown the log; failures already log at error in supervisor.
    workerLogger.debug('span_completed', {
      span: `processor.${run.processor}`,
      status: run.status,
      durationMs: run.durationMs,
      processed: run.processed,
    });
  });
  supervisor.register({ name: 'outbox-publisher', run: () => publisher.publishBatch() });
  supervisor.register({ name: 'messaging-webhooks', run: () => webhookProcessor.processBatch() });
  supervisor.register({
    name: 'outbound-messages',
    run: () => outboundMessageProcessor.processBatch(),
  });
  supervisor.register({
    name: 'integration-sync',
    run: () => integrationSyncProcessor.processBatch(),
  });
  supervisor.register({
    name: 'commerce-sync-applier',
    run: () => commerceSyncApplier.processBatch(),
  });
  supervisor.register({
    name: 'webhook-subscriptions',
    run: () => webhookSubscriptionProcessor.processBatch(),
  });
  supervisor.register({
    name: 'provider-actions',
    run: () => providerActionProcessor.processBatch(),
  });
  supervisor.register({
    name: 'automation-runs',
    run: () => automationProcessor.processDueBatch(),
  });
  supervisor.register({
    name: 'developer-webhooks',
    run: () => developerWebhookProcessor.processBatch(),
  });
  supervisor.register({
    name: 'governance-retention',
    run: () => governanceRetentionProcessor.processBatch(),
    // Hourly: retention is measured in days, and each run is one
    // bounded batch. No enabled tenant policy = nothing deleted.
    intervalMs: 60 * 60 * 1000,
  });
  supervisor.register({
    name: 'ticket-sla',
    run: () => ticketSlaProcessor.processBatch(),
    intervalMs: environment.SLA_EVALUATION_INTERVAL_MS,
  });
  const startedAt = new Date().toISOString();
  const coordination = (orchestrator: { ready(): boolean } | undefined): string =>
    !temporalConfigured
      ? 'not_configured_development_only'
      : orchestrator?.ready()
        ? 'running'
        : 'not_ready';
  const healthSnapshot = () => ({
    service: 'worker',
    startedAt,
    updatedAt: new Date().toISOString(),
    natsConnected: !nats.isClosed(),
    recoveryCoordination: coordination(recoveryOrchestrator),
    campaignCoordination: coordination(campaignOrchestrator),
    processorsDegraded: supervisor.degraded(),
    processors: supervisor.snapshot(),
  });
  // Shared-volume snapshot for the API admin panel (queue item 20): the
  // health server stays loopback-only, the file is how the API sees
  // real worker state. Atomic rename so readers never see a torn file.
  const writeHealthFile = async (): Promise<void> => {
    if (!environment.WORKER_HEALTH_FILE) return;
    const temporary = `${environment.WORKER_HEALTH_FILE}.tmp-${String(process.pid)}`;
    try {
      await writeFile(temporary, JSON.stringify(healthSnapshot()), { mode: 0o600 });
      await rename(temporary, environment.WORKER_HEALTH_FILE);
    } catch (error) {
      workerLogger.warn('worker_health_file_write_failed', describeError(error));
    }
  };
  const healthFileTimer = environment.WORKER_HEALTH_FILE
    ? setInterval(() => void writeHealthFile(), 15_000)
    : undefined;
  healthFileTimer?.unref();
  void writeHealthFile();

  const healthServer = createServer((request, response) => {
    const pathname = (request.url ?? '').split('?')[0];
    const sendJson = (statusCode: number, body: unknown): void => {
      response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    if (pathname === '/health/live') {
      sendJson(200, {
        status: 'ok',
        service: 'worker',
        uptimeSeconds: Math.round(process.uptime()),
      });
      return;
    }
    if (pathname === '/metrics') {
      const allowed = metricsAccessAllowed({
        token: environment.METRICS_TOKEN,
        authorization: request.headers.authorization,
        remoteAddress: request.socket.remoteAddress,
      });
      if (!allowed) {
        sendJson(401, { statusCode: 401, error: 'Unauthorized' });
        return;
      }
      void renderWorkerMetrics(db, environment.BACKUP_MARKER_FILE, supervisor.snapshot())
        .then((body) => {
          response.writeHead(200, {
            'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          });
          response.end(body);
        })
        .catch((error: unknown) => {
          workerLogger.error('metrics_render_failed', describeError(error));
          sendJson(500, { statusCode: 500, error: 'Internal Server Error' });
        });
      return;
    }
    if (pathname !== '/health' && pathname !== '/health/ready') {
      response.writeHead(404).end();
      return;
    }
    // Readiness: DB + NATS + Temporal coordination critical; degraded
    // processors report degraded but stay ready (backoff is recovery).
    void evaluateReadiness([
      {
        name: 'database',
        critical: true,
        check: async () => {
          await sql`select 1`.execute(db);
          return true;
        },
      },
      { name: 'nats', critical: true, check: () => Promise.resolve(!nats.isClosed()) },
      {
        name: 'temporal',
        critical: temporalConfigured,
        ...(temporalConfigured
          ? {
              check: () =>
                Promise.resolve(
                  coordination(recoveryOrchestrator) === 'running' &&
                    coordination(campaignOrchestrator) === 'running',
                ),
            }
          : {}),
      },
      {
        name: 'processors',
        critical: false,
        check: () => Promise.resolve(!supervisor.degraded()),
      },
    ]).then((report) => {
      sendJson(report.ready ? 200 : 503, {
        ...healthSnapshot(),
        status: report.ready ? report.status : 'not_ready',
        ready: report.ready,
        checkedAt: report.checkedAt,
        components: report.components,
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    // Loopback only: the health/metrics server must not be reachable
    // from other containers or the host network. A Prometheus scraper
    // runs on the same host/network namespace or uses the token via a
    // private route the operator adds deliberately (docs/OBSERVABILITY.md).
    healthServer.listen(environment.WORKER_HEALTH_PORT, '127.0.0.1', resolve);
  });
  workerLogger.info('worker_started', {
    healthPort: environment.WORKER_HEALTH_PORT,
    slaEvaluationIntervalMs: environment.SLA_EVALUATION_INTERVAL_MS,
    recoveryCoordination: recoveryOrchestrator ? 'enabled' : 'not_configured_development_only',
    campaignCoordination: campaignOrchestrator ? 'enabled' : 'not_configured_development_only',
    healthFileConfigured: Boolean(environment.WORKER_HEALTH_FILE),
    metricsTokenConfigured: Boolean(environment.METRICS_TOKEN),
  });
  const shutdown = new AbortController();
  const close = async (): Promise<void> => {
    shutdown.abort();
    if (healthFileTimer) clearInterval(healthFileTimer);
    await recoveryOrchestrator?.close();
    await campaignOrchestrator?.close();
    await automationConsumer?.close();
    await operatorChannelConsumer?.close();
    await Promise.all([
      nats.drain(),
      destroyDatabase(db),
      new Promise<void>((resolve, reject) =>
        healthServer.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      ),
    ]);
  };
  process.once('SIGTERM', () => void close());
  process.once('SIGINT', () => void close());

  while (!shutdown.signal.aborted) {
    // Per-processor failure isolation with backoff lives in the supervisor;
    // a throwing batch can no longer stall or kill the other processors.
    const processed = await supervisor.runOnce();
    if (processed === 0) await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
}

void main();
