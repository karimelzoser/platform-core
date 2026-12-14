import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CommandObserver } from '@platform/command-execution';
import { databasePoolStats, sql, type PlatformDatabase } from '@platform/database';
import {
  MetricsRegistry,
  createLogger,
  describeQueueGauges,
  enterTraceContext,
  formatTraceparent,
  parseLogLevel,
  renderBackupMarker,
  renderDbPoolStats,
  renderQueueSnapshot,
  resolveTraceContext,
  routeGroup,
  spanExporterFromEnv,
  statusClass,
  type Logger,
  type QueueSnapshot,
  type SpanExporter,
} from '@platform/observability';
import { resolveCorrelationId } from './http-abuse-controls.js';

/**
 * API observability wiring (queue item 20): one shared structured
 * logger, RED metrics per route group, trace context per request.
 * Fastify's default logger is disabled in main.ts; the onResponse hook
 * below is the request log — method, route group, status, duration and
 * correlation/trace ids only, never headers, bodies or raw paths.
 */

export const apiLogger: Logger = createLogger({
  service: 'api',
  level: parseLogLevel(process.env.LOG_LEVEL),
});

export const apiMetrics = new MetricsRegistry('api');
describeQueueGauges(apiMetrics);
apiMetrics.describe('platform_http_requests_total', 'HTTP requests by route group and status');
apiMetrics.describe(
  'platform_http_request_duration_seconds',
  'HTTP request duration by route group',
);
apiMetrics.describe('platform_command_duration_seconds', 'Domain command duration by action');
apiMetrics.describe('platform_span_duration_seconds', 'Span duration by name and status');

export const apiSpanExporter: SpanExporter | undefined = spanExporterFromEnv('api');

/** Command span timing: structured log + histogram, coarse labels only. */
export const commandObserver: CommandObserver = (observation) => {
  apiLogger.info('span_completed', {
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
  apiMetrics.observeDurationSeconds(
    'platform_command_duration_seconds',
    observation.durationMs / 1000,
    { action: observation.action, status: observation.status },
  );
  apiSpanExporter?.export({
    name: 'command.execute',
    traceId: observation.traceId,
    spanId: observation.traceId.slice(0, 16),
    startedAtMs: Date.now() - observation.durationMs,
    durationMs: observation.durationMs,
    status: observation.status === 'error' ? 'error' : 'ok',
  });
};

interface RequestTiming {
  startedAt: number;
  route: string;
  method: string;
  requestId: string;
  traceId: string;
}

const timingByRequest = new WeakMap<FastifyRequest, RequestTiming>();

export function applyObservability(instance: FastifyInstance): void {
  instance.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done) => {
    const correlationId = resolveCorrelationId(request.headers['x-correlation-id']);
    // Mutate so downstream hooks/controllers resolve the same id.
    request.headers['x-correlation-id'] = correlationId;
    const context = resolveTraceContext({
      traceparent: request.headers.traceparent,
      correlationId,
    });
    enterTraceContext(context);
    reply.header('x-correlation-id', correlationId);
    reply.header('traceparent', formatTraceparent(context));
    const pathname = request.url.split('?')[0] ?? request.url;
    timingByRequest.set(request, {
      startedAt: performance.now(),
      route: routeGroup(pathname),
      method: request.method,
      requestId: correlationId,
      traceId: context.traceId,
    });
    done();
  });

  instance.addHook('onResponse', (request: FastifyRequest, reply: FastifyReply, done) => {
    const timing = timingByRequest.get(request);
    if (timing && timing.route !== 'health' && timing.route !== 'metrics') {
      const durationMs = Math.round((performance.now() - timing.startedAt) * 1000) / 1000;
      const status = statusClass(reply.statusCode);
      apiMetrics.increment('platform_http_requests_total', {
        route: timing.route,
        method: timing.method,
        status,
      });
      apiMetrics.observeDurationSeconds(
        'platform_http_request_duration_seconds',
        durationMs / 1000,
        { route: timing.route, method: timing.method },
      );
      const fields = {
        method: timing.method,
        route: timing.route,
        statusCode: reply.statusCode,
        durationMs,
        requestId: timing.requestId,
        correlationId: timing.requestId,
        traceId: timing.traceId,
      };
      if (reply.statusCode >= 500) apiLogger.error('http_request_completed', fields);
      else if (reply.statusCode >= 400) apiLogger.warn('http_request_completed', fields);
      else apiLogger.info('http_request_completed', fields);
    }
    done();
  });
}

/**
 * Render /metrics: in-process RED/process series plus scrape-time queue
 * depths, DB pool and backup-marker gauges. A failed queue snapshot
 * renders platform_queue_snapshot_ok 0 rather than stale numbers.
 */
export async function renderApiMetrics(
  database: PlatformDatabase,
  backupMarkerFile: string | undefined,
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
  renderQueueSnapshot(apiMetrics, snapshot);
  renderDbPoolStats(apiMetrics, databasePoolStats(database));
  if (backupMarkerFile) {
    const mtimeMs = await stat(backupMarkerFile).then(
      (info) => info.mtimeMs,
      () => null,
    );
    renderBackupMarker(apiMetrics, { configured: true, mtimeMs });
  }
  return apiMetrics.render();
}
