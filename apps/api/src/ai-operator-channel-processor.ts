import { resolveAiTool } from '@platform/ai-tools';
import { resolveOperator } from '@platform/ai-tools/operators';
import type { TenantRequestContext } from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { deriveTraceId } from '@platform/observability';
import type { AiOperatorsService } from './ai-operators.service.js';

/**
 * Inbound channel processor (workstream 11, increment 2).
 *
 * Intake is the worker's durable JetStream consumer on the committed
 * `messaging.message.received` outbox event: it writes one deduped
 * ai.operator_channel_triggers row per configured operator (migration
 * 0067). This processor — in the API process, where the operator runtime,
 * AiToolsService and knowledge search live — claims due triggers through
 * the SECURITY DEFINER claim function and runs each through the normal
 * AiOperatorsService.run path, so mode/kill-switch/caps/eval-gate/
 * confidence/handover behaviour is identical to a manual run:
 * SUGGEST records a draft and never sends, APPROVE_EACH parks it,
 * AUTO_WITHIN_POLICY sends only within policy.
 *
 * Identity: per-tenant AI service context holding ai.operators.run,
 * knowledge.read (members scope only — manager/admin knowledge must not
 * leak into customer answers) and exactly the operator definition's tool
 * permissions. Tenant tool grants, RBAC/OPA, approval, idempotency, audit
 * and outbox are re-checked downstream by AiToolsService/CommandExecutor.
 *
 * Conversation context is bounded: the last 10 messages, 500 chars each,
 * passed as untrusted data. Citations from knowledge search travel with
 * the recorded run as usual.
 */

export interface ClaimedChannelTrigger {
  id: string;
  tenant_id: string;
  operator_id: string;
  conversation_id: string;
  message_id: string;
  attempts: number;
}

const MAX_ATTEMPTS = 5;

export class AiOperatorChannelProcessor {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly operators: Pick<AiOperatorsService, 'run'>,
    private readonly workerId: string,
  ) {}

  /** Claim and process one batch. Returns triggers completed/skipped. */
  public async processBatch(batchSize = 10): Promise<number> {
    const claimed = await sql<ClaimedChannelTrigger>`
      select * from ai.claim_operator_channel_triggers(${this.workerId}, ${batchSize}, 120)
    `.execute(this.database);
    let done = 0;
    for (const trigger of claimed.rows) {
      try {
        await this.processOne(trigger);
        done += 1;
      } catch (error) {
        await this.recordFailure(trigger, error);
      }
    }
    return done;
  }

  /** Visible for tests: process one claimed trigger end to end. */
  public async processOne(trigger: ClaimedChannelTrigger): Promise<void> {
    const definition = resolveOperator(trigger.operator_id);
    const context: TenantRequestContext = {
      tenantId: trigger.tenant_id,
      actorId: null,
      subject: `ai-operator:${definition.id}`,
      requestId: `operator-channel:${trigger.id}`,
      correlationId: `operator-channel:${trigger.message_id}`,
      traceId: deriveTraceId(`operator-channel:${trigger.message_id}`),
      actorType: 'AI',
      permissions: [
        'ai.operators.run',
        'knowledge.read',
        ...definition.allowedTools.map(
          (grant) => resolveAiTool(grant.toolId, grant.toolVersion).permission,
        ),
      ],
    };
    const loaded = await withTenantTransaction(this.database, context, async (transaction) => {
      const messages = await sql<{
        id: string;
        direction: string;
        body: string;
      }>`
        select id, direction, left(body, 500) as body
        from messaging.messages
        where conversation_id = ${trigger.conversation_id}::uuid
        order by sent_at desc, id desc
        limit 10`.execute(transaction);
      return messages.rows.reverse();
    });
    const latest = loaded.find((message) => message.id === trigger.message_id);
    if (!latest || latest.direction !== 'INBOUND') {
      // Message gone or not inbound (cross-tenant/forged trigger): skip
      // permanently, never run on absent content.
      await this.finish(trigger, 'SKIPPED', null, 'Trigger message not found as inbound');
      return;
    }
    const contextText = loaded
      .filter((message) => message.id !== trigger.message_id)
      .map((message) => `${message.direction === 'INBOUND' ? 'Customer' : 'Team'}: ${message.body}`)
      .join('\n')
      .slice(0, 4000);
    const outcome = await this.operators.run(context, definition.id, {
      text: latest.body.slice(0, 8000),
      channel: {
        conversationId: trigger.conversation_id,
        messageId: trigger.message_id,
        ...(contextText ? { contextText } : {}),
      },
    });
    await this.finish(trigger, 'COMPLETED', outcome.runId, null);
  }

  private async finish(
    trigger: ClaimedChannelTrigger,
    state: 'COMPLETED' | 'SKIPPED',
    runId: string | null,
    error: string | null,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: trigger.tenant_id,
        actorId: null,
        subject: 'ai-operator-channel',
        requestId: `operator-channel:${trigger.id}`,
      },
      async (transaction) => {
        await sql`update ai.operator_channel_triggers set
            state = ${state}, run_id = ${runId}::uuid, last_error = ${error},
            claimed_by = null, claimed_at = null
          where id = ${trigger.id}::uuid and claimed_by = ${this.workerId}`.execute(transaction);
      },
    );
  }

  private async recordFailure(trigger: ClaimedChannelTrigger, error: unknown): Promise<void> {
    const message = (error instanceof Error ? error.message : 'Channel trigger failed').slice(
      0,
      2000,
    );
    const dead = trigger.attempts >= MAX_ATTEMPTS;
    await withTenantTransaction(
      this.database,
      {
        tenantId: trigger.tenant_id,
        actorId: null,
        subject: 'ai-operator-channel',
        requestId: `operator-channel:${trigger.id}`,
      },
      async (transaction) => {
        await sql`update ai.operator_channel_triggers set
            state = ${dead ? 'DEAD_LETTER' : 'FAILED'},
            last_error = ${message},
            next_attempt_at = now() + make_interval(secs => least(3600, 2 ^ least(attempts, 10))),
            claimed_by = null, claimed_at = null
          where id = ${trigger.id}::uuid and claimed_by = ${this.workerId}`.execute(transaction);
      },
    );
  }
}
