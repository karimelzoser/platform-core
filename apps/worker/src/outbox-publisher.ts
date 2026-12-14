import { sql, type PlatformDatabase } from '@platform/database';
import { RetentionPolicy, StorageType, StringCodec, headers, type NatsConnection } from 'nats';
import { deriveTraceId, formatTraceparent, newSpanId } from '@platform/observability';
import { workerLogger } from './observability.js';

const codec = StringCodec();

interface ClaimedOutboxEvent {
  id: string;
  tenant_id: string;
  event_type: string;
  event_version: number;
  source: string;
  correlation_id: string | null;
  trace_id: string | null;
  causation_id: string | null;
  actor_type: 'USER' | 'AI' | 'SYSTEM' | 'SERVICE' | 'INTEGRATION';
  actor_id: string | null;
  resource_type: string;
  resource_id: string;
  occurred_at: Date;
  data: Record<string, unknown>;
}

export class OutboxPublisher {
  public constructor(
    private readonly db: PlatformDatabase,
    private readonly nats: NatsConnection,
    private readonly workerId: string,
  ) {}

  public async ensureEventStream(): Promise<void> {
    const manager = await this.nats.jetstreamManager();
    try {
      await manager.streams.info('PLATFORM_EVENTS');
    } catch {
      await manager.streams.add({
        name: 'PLATFORM_EVENTS',
        subjects: ['platform.>'],
        retention: RetentionPolicy.Limits,
        storage: StorageType.File,
        // Bounded retention for new streams (audit P1-7): committed events
        // are canonical in PostgreSQL, so the stream is a coordination
        // transport, not an archive. Existing streams keep their config
        // until an operator updates them; see docs/WORKFLOWS.md.
        max_age: 90 * 24 * 60 * 60 * 1_000_000_000,
        max_bytes: 1024 * 1024 * 1024,
      });
    }
  }

  public async publishBatch(batchSize = 25): Promise<number> {
    const claimed = await sql<ClaimedOutboxEvent>`
      select * from platform.claim_outbox_events(${this.workerId}, ${batchSize}, 60)
    `.execute(this.db);
    const jetstream = this.nats.jetstream();

    for (const event of claimed.rows) {
      try {
        const envelope = {
          id: event.id,
          type: event.event_type,
          version: event.event_version,
          tenantId: event.tenant_id,
          occurredAt: event.occurred_at.toISOString(),
          source: event.source,
          correlationId: event.correlation_id ?? undefined,
          causationId: event.causation_id ?? undefined,
          // Trace continuity API -> command -> outbox -> worker: the
          // stored trace id, or the deterministic derivation from the
          // correlation id for rows written without one.
          traceId:
            event.trace_id ??
            (event.correlation_id ? deriveTraceId(event.correlation_id) : undefined),
          actor: { type: event.actor_type, id: event.actor_id ?? undefined },
          resource: { type: event.resource_type, id: event.resource_id },
          data: event.data,
        };
        const publishHeaders = headers();
        if (envelope.traceId) {
          publishHeaders.set(
            'traceparent',
            formatTraceparent({ traceId: envelope.traceId, spanId: newSpanId() }),
          );
        }
        await jetstream.publish(
          `platform.${event.event_type}.v${String(event.event_version)}`,
          codec.encode(JSON.stringify(envelope)),
          { msgID: event.id, headers: publishHeaders },
        );
        workerLogger.debug('outbox_event_published', {
          eventType: event.event_type,
          tenantId: event.tenant_id,
          correlationId: event.correlation_id ?? undefined,
          traceId: envelope.traceId,
        });
        await sql`select platform.mark_outbox_published(${event.id}::uuid, ${this.workerId})`.execute(
          this.db,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown NATS publishing error';
        await sql`select platform.record_outbox_failure(${event.id}::uuid, ${this.workerId}, ${message}, 8)`.execute(
          this.db,
        );
      }
    }
    return claimed.rows.length;
  }
}
