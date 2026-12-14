import { AI_OPERATORS } from '@platform/ai-tools/operators';
import { eventEnvelopeSchema, type EventEnvelope } from '@platform/contracts';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { AckPolicy, DeliverPolicy, StringCodec, type NatsConnection } from 'nats';
import { COORDINATION_MAX_DELIVER, handleCoordinationFailure } from './coordination-support.js';

const codec = StringCodec();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Inbound channel intake for AI operators (workstream 11, increment 2).
 *
 * A durable JetStream consumer on the committed-event stream, filtered to
 * `messaging.message.received` (written to the transactional outbox by the
 * messaging webhook processor in the same transaction as the inbound
 * message). For each event it writes one deduped
 * ai.operator_channel_triggers row per operator the tenant has opted in
 * (channel_trigger_enabled, mode not OFF, no kill switch, channel-eligible
 * definition). No opt-in = no row = no run, no spend.
 *
 * The API-side AiOperatorChannelProcessor claims triggers and runs them
 * through AiOperatorsService, where mode/caps/eval-gate/confidence/
 * handover are enforced. Intake itself never calls a model and never
 * sends anything. Duplicate delivery is a no-op via the
 * (tenant_id, message_id, operator_id) unique constraint.
 */
export class OperatorChannelIntake {
  public constructor(private readonly database: PlatformDatabase) {}

  /** Returns trigger operator ids created (empty = not applicable/dup). */
  public async handleEvent(event: EventEnvelope): Promise<string[]> {
    if (event.type !== 'messaging.message.received') return [];
    const conversationId = event.data.conversationId;
    const messageId = event.data.messageId;
    if (
      typeof conversationId !== 'string' ||
      typeof messageId !== 'string' ||
      !UUID.test(conversationId) ||
      !UUID.test(messageId)
    )
      return [];
    const eligible = new Set(
      AI_OPERATORS.filter((operator) => operator.channelEligible).map((operator) => operator.id),
    );
    return withTenantTransaction(
      this.database,
      {
        tenantId: event.tenantId,
        actorId: null,
        subject: 'worker:operator-channel',
        requestId: event.id,
      },
      async (transaction) => {
        const tenantKill = await sql<{ kill_switch: boolean }>`
          select kill_switch from ai.operator_tenant_controls`.execute(transaction);
        if (tenantKill.rows[0]?.kill_switch) return [];
        const configs = await sql<{ operator_id: string }>`
          select operator_id from ai.operator_configs
          where channel_trigger_enabled = true
            and mode <> 'OFF'
            and kill_switch = false`.execute(transaction);
        const created: string[] = [];
        for (const config of configs.rows) {
          if (!eligible.has(config.operator_id)) continue;
          const inserted = await sql<{ id: string }>`
            insert into ai.operator_channel_triggers (
              tenant_id, operator_id, conversation_id, message_id, outbox_event_id
            ) values (
              ${event.tenantId}::uuid, ${config.operator_id},
              ${conversationId}::uuid, ${messageId}::uuid, ${event.id}::uuid
            )
            on conflict (tenant_id, message_id, operator_id) do nothing
            returning id`.execute(transaction);
          if (inserted.rows[0]) created.push(config.operator_id);
        }
        return created;
      },
    );
  }
}

export async function startOperatorChannelConsumer(options: {
  intake: OperatorChannelIntake;
  nats: NatsConnection;
}): Promise<{ ready(): boolean; close(): Promise<void> }> {
  const manager = await options.nats.jetstreamManager();
  const durable = 'platform-operator-channel-v1';
  try {
    await manager.consumers.info('PLATFORM_EVENTS', durable);
  } catch {
    await manager.consumers.add('PLATFORM_EVENTS', {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      // New consumer: only events from now on. Replaying history would
      // trigger operators on old customer messages nobody asked about.
      deliver_policy: DeliverPolicy.New,
      filter_subject: 'platform.messaging.message.received.v1',
      max_deliver: COORDINATION_MAX_DELIVER,
      ack_wait: 30_000_000_000,
    });
  }
  const consumer = await options.nats.jetstream().consumers.get('PLATFORM_EVENTS', durable);
  const messages = await consumer.consume({ max_messages: 10 });
  let failed = false;
  const consumption = (async () => {
    for await (const message of messages) {
      try {
        const event = eventEnvelopeSchema.parse(JSON.parse(codec.decode(message.data)) as unknown);
        await options.intake.handleEvent(event);
        message.ack();
      } catch (error) {
        handleCoordinationFailure('operator-channel', message, error);
      }
    }
  })();
  void consumption.catch(() => {
    failed = true;
  });
  return {
    ready: () => !failed,
    close: async () => {
      messages.stop();
      await consumption;
    },
  };
}
