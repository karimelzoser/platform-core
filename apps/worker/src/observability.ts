import { stat } from 'node:fs/promises';
import type { CommandObserver } from '@platform/command-execution';
import { databasePoolStats, sql, type PlatformDatabase } from '@platform/database';
import {
  MetricsRegistry,
  createLogger,
  describeQueueGauges,
  parseLogLevel,
  renderBackupMarker,
  renderDbPoolStats,
  renderQueueSnapshot,
  spanExporterFromEnv,
  type Logger,
  type QueueSnapshot,
  type SpanExporter,
} from '@platform/observability';
import type { ProcessorState } from './processor-supervisor.js';

/**
 * Worker observability wiring (queue item 20): the same shared logger
 * and metrics registry shape as the API, service="worker". Processor
 * batches, command executions and provider calls emit span timing logs;
 * /metrics on the loopback health server renders queue depths, pool,
 * processor and backup-marker gauges at scrape time.
 */

export const workerLogger: Logger = createLogger({
  service: 'worker',
  level: parseLogLevel(process.env.LOG_LEVEL),
});

export const workerMetrics = new MetricsRegistry('worker');
describeQueueGauges(workerMetrics);
workerMetrics.describe('platform_worker_processor_runs_total', 'Processor batches by outcome');
workerMetrics.describe(
  'platform_worker_processor_duration_seconds',
  'Processor batch duration by processor',
);
workerMetrics.describe('platform_worker_processor_degraded', '1 while a processor is in backoff');
workerMetrics.describe('platform_command_duration_seconds', 'Domain command duration by action');
workerMetrics.describe('platform_span_duration_seconds', 'Span duration by name and status');
workerMetrics.describe(
  'platform_provider_call_duration_seconds',
  'Provider call duration by connector and action type',
);

export const workerSpanExporter: SpanExporter | undefined = spanExporterFromEnv('worker');

export const commandObserver: CommandObserver = (observation) => {
  workerLogger.info('span_completed', {
    span: 'command.execute',
    action: observation.action,
    status: observation.status,
    durationMs: observation.durationMs,
    tenantId: observation.tenantId,
    requestId: observation.requestId,
    correlationId: observation.correlationId,
    traceId: observation.traceId,
    ...(observation.replayed !== undefined ? { replayed: observation.replayed } : {}),
  });
  workerMetrics.observeDurationSeconds(
    'platform_command_duration_seconds',
    observation.durationMs / 1000,
    { action: observation.action, status: observation.status },
  );
  workerSpanExporter?.export({
    name: 'command.execute',
    traceId: observation.traceId,
    spanId: observation.traceId.slice(0, 16),
    startedAtMs: Date.now() - observation.durationMs,
    durationMs: observation.durationMs,
    status: observation.status === 'error' ? 'error' : 'ok',
  });
};

/** Adapter for legacy structured-event log callbacks in processors. */
export function logStructuredEvent(event: Record<string, unknown>): void {
  const { level, event: name, ...fields } = event;
  const eventName = typeof name === 'string' ? name : 'worker_event';
  if (level === 'error') workerLogger.error(eventName, fields);
  else if (level === 'warn') workerLogger.warn(eventName, fields);
  else workerLogger.info(eventName, fields);
}

export async function renderWorkerMetrics(
  database: PlatformDatabase,
  backupMarkerFile: string | undefined,
  processors: readonly ProcessorState[],
): Promise<string> {
  let snapshot: QueueSnapshot | null = null;
  try {
    const result =
      await sql<QueueSnapshot>`select * from platform.observability_queue_snapshot()`.execute(
        database,
      );
    const row = result.rows[0];
    if (row) {
      snapshot = Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, Number(value)]),
      ) as unknown as QueueSnapshot;
    }
  } catch {
    snapshot = null;
  }
  renderQueueSnapshot(workerMetrics, snapshot);
  renderDbPoolStats(workerMetrics, databasePoolStats(database));
  for (const processor of processors) {
    workerMetrics.setGauge(
      'platform_worker_processor_degraded',
      processor.consecutiveFailures > 0 ? 1 : 0,
      { processor: processor.name },
    );
  }
  if (backupMarkerFile) {
    const mtimeMs = await stat(backupMarkerFile).then(
      (info) => info.mtimeMs,
      () => null,
    );
    renderBackupMarker(workerMetrics, { configured: true, mtimeMs });
  }
  return workerMetrics.render();
}
