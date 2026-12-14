import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { deriveTraceId } from '@platform/contracts';
import { describeError, type Logger } from './logger.js';
import type { MetricsRegistry } from './metrics.js';

/**
 * Trace propagation without a vendor SDK (queue item 20). W3C
 * `traceparent` in/out at the HTTP edge; the trace id then rides the
 * existing correlation path (command context -> outbox trace_id column /
 * correlation derivation -> worker envelope + NATS header), so one id
 * follows API -> command -> outbox -> worker -> provider call. Span
 * timing is emitted as structured logs + duration histograms. An
 * OpenTelemetry OTLP/JSON exporter is env-gated and off by default:
 * setting OTEL_EXPORTER_OTLP_ENDPOINT posts finished spans there,
 * fire-and-forget and bounded; nothing requires it to run.
 */

export interface TraceContext {
  traceId: string;
  spanId: string;
  requestId: string;
  correlationId: string;
  tenantId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function currentTraceContext(): TraceContext | undefined {
  return storage.getStore();
}

export function runWithTraceContext<T>(context: TraceContext, operation: () => T): T {
  return storage.run(context, operation);
}

/** Enter the context for the current async chain (HTTP request hook). */
export function enterTraceContext(context: TraceContext): void {
  storage.enterWith(context);
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function newTraceId(): string {
  const id = randomBytes(16).toString('hex');
  return id === '0'.repeat(32) ? `${id.slice(0, 31)}1` : id;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/iu;

export function parseTraceparent(
  value: string | string[] | undefined,
): { traceId: string; parentSpanId: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TRACEPARENT.exec(value.trim());
  if (!match?.[1] || !match[2]) return undefined;
  const traceId = match[1].toLowerCase();
  if (traceId === '0'.repeat(32) || match[2] === '0'.repeat(16)) return undefined;
  return { traceId, parentSpanId: match[2].toLowerCase() };
}

export function formatTraceparent(context: Pick<TraceContext, 'traceId' | 'spanId'>): string {
  return `00-${context.traceId}-${context.spanId}-01`;
}

/**
 * Resolve the trace context for one inbound request: a valid incoming
 * traceparent wins; otherwise the trace id derives deterministically
 * from the correlation id so downstream hops derive the same id.
 */
export function resolveTraceContext(input: {
  traceparent: string | string[] | undefined;
  correlationId: string;
}): TraceContext {
  const incoming = parseTraceparent(input.traceparent);
  return {
    traceId: incoming?.traceId ?? deriveTraceId(input.correlationId),
    spanId: newSpanId(),
    requestId: input.correlationId,
    correlationId: input.correlationId,
  };
}

export { deriveTraceId };

export interface SpanOptions {
  logger: Logger;
  metrics?: MetricsRegistry;
  /** Histogram name; labels stay coarse (span name + status only). */
  metricName?: string;
  fields?: Record<string, unknown>;
  exporter?: SpanExporter;
}

export interface FinishedSpan {
  name: string;
  traceId: string;
  spanId: string;
  startedAtMs: number;
  durationMs: number;
  status: 'ok' | 'error';
}

/**
 * Time one unit of work (command execution, provider call, processor
 * batch). Logs span_completed/span_failed with duration and correlation
 * fields; rethrows errors untouched.
 */
export async function withSpan<T>(
  name: string,
  options: SpanOptions,
  operation: () => Promise<T>,
): Promise<T> {
  const context = currentTraceContext();
  const spanId = newSpanId();
  const traceId = context?.traceId ?? newTraceId();
  const startedAtMs = Date.now();
  const started = performance.now();
  const finish = (status: 'ok' | 'error', error?: unknown): void => {
    const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
    const fields: Record<string, unknown> = {
      span: name,
      traceId,
      spanId,
      durationMs,
      status,
      ...(context
        ? {
            requestId: context.requestId,
            correlationId: context.correlationId,
            ...(context.tenantId ? { tenantId: context.tenantId } : {}),
          }
        : {}),
      ...options.fields,
      ...(error !== undefined ? describeError(error) : {}),
    };
    if (status === 'ok') options.logger.info('span_completed', fields);
    else options.logger.error('span_failed', fields);
    options.metrics?.observeDurationSeconds(
      options.metricName ?? 'platform_span_duration_seconds',
      durationMs / 1000,
      {
        span: name,
        status,
      },
    );
    options.exporter?.export({
      name,
      traceId,
      spanId,
      startedAtMs,
      durationMs,
      status,
    });
  };
  try {
    const result = await operation();
    finish('ok');
    return result;
  } catch (error) {
    finish('error', error);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Optional OTLP/JSON exporter (env-gated, off by default)             */
/* ------------------------------------------------------------------ */

export interface SpanExporter {
  export(span: FinishedSpan): void;
}

export interface OtlpExporterOptions {
  endpoint: string;
  service: string;
  fetchFn?: typeof fetch;
  /** Bounded in-flight posts; excess spans are dropped, never queued. */
  maxInFlight?: number;
}

export function createOtlpSpanExporter(options: OtlpExporterOptions): SpanExporter {
  const fetchFn = options.fetchFn ?? fetch;
  const maxInFlight = options.maxInFlight ?? 8;
  let inFlight = 0;
  return {
    export(span: FinishedSpan): void {
      if (inFlight >= maxInFlight) return;
      inFlight += 1;
      const startNs = BigInt(span.startedAtMs) * 1_000_000n;
      const endNs = startNs + BigInt(Math.round(span.durationMs * 1_000_000));
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: options.service } }],
            },
            scopeSpans: [
              {
                scope: { name: '@platform/observability' },
                spans: [
                  {
                    traceId: span.traceId,
                    spanId: span.spanId,
                    name: span.name,
                    kind: 1,
                    startTimeUnixNano: startNs.toString(),
                    endTimeUnixNano: endNs.toString(),
                    status: { code: span.status === 'ok' ? 1 : 2 },
                  },
                ],
              },
            ],
          },
        ],
      };
      void fetchFn(options.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000),
      })
        .catch(() => undefined)
        .finally(() => {
          inFlight -= 1;
        });
    },
  };
}

/** Exporter from env: only when OTEL_EXPORTER_OTLP_ENDPOINT is set. */
export function spanExporterFromEnv(
  service: string,
  environment: NodeJS.ProcessEnv = process.env,
): SpanExporter | undefined {
  const endpoint = environment.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return undefined;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    // Accept either a collector base or the full traces path.
    const tracesUrl = url.pathname.endsWith('/v1/traces')
      ? url.toString()
      : new URL('/v1/traces', url).toString();
    return createOtlpSpanExporter({ endpoint: tracesUrl, service });
  } catch {
    return undefined;
  }
}
