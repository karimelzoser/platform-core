import {
  automationAction,
  type AutomationAction,
  type AutomationActionOutcome,
} from '@platform/automation';
import {
  ApprovalRequiredError,
  type CommandDefinition,
  type CommandExecutor,
  type TenantRequestContext,
} from '@platform/command-execution';
import { sql } from '@platform/database';
import { z } from 'zod';

const uuidSchema = z.guid();

/**
 * Maps each allowlisted automation action to its canonical command definition.
 * Action, permission, risk, resource, event and mutation mirror the domain
 * service command of the same name exactly (tickets/messaging/sales), so an
 * automation invocation is indistinguishable in audit/outbox/approval terms
 * from a human one — only the actor differs (per-tenant automation service
 * identity). A key outside the @platform/automation allowlist has no mapping
 * and throws before anything executes.
 */
export function automationCommandDefinition(
  action: AutomationAction,
  rawInputs: Record<string, unknown>,
  tenantId: string,
): {
  definition: CommandDefinition<Record<string, unknown>, Record<string, unknown>>;
  input: Record<string, unknown>;
} {
  switch (action.key) {
    case 'tickets.record.assign': {
      const input = z
        .object({ ticketId: uuidSchema, assigneeId: uuidSchema.nullable().optional() })
        .parse(rawInputs);
      const assigneeId = input.assigneeId ?? null;
      return {
        input: { ticketId: input.ticketId, assigneeId },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'ticket', id: input.ticketId }),
          event: { type: 'tickets.record.assigned', data: (_input, result) => result },
          audit: { afterState: (_input, result) => result },
          execute: async (transaction) => {
            const updated = await sql<{ id: string }>`update tickets.records
              set assigned_to = ${assigneeId}::uuid
              where id = ${input.ticketId}::uuid
                and (${assigneeId}::uuid is null or exists (
                  select 1 from identity.memberships
                  where user_id = ${assigneeId}::uuid and status = 'ACTIVE'
                )) returning id`.execute(transaction);
            if (!updated.rows[0]) throw new Error('Ticket or active tenant assignee was not found');
            return { ticketId: input.ticketId, assigneeId };
          },
        },
      };
    }
    case 'tickets.record.resolve': {
      const input = z.object({ ticketId: uuidSchema }).parse(rawInputs);
      return {
        input: { ticketId: input.ticketId, status: 'RESOLVED' },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'ticket', id: input.ticketId }),
          event: { type: 'tickets.record.resolved', data: (_input, result) => result },
          audit: { afterState: (_input, result) => result },
          execute: async (transaction) => {
            const updated = await sql<{ id: string; sla_policy_id: string | null }>`
              update tickets.records set
                status = 'RESOLVED',
                resolved_at = now(),
                sla_paused_seconds = sla_paused_seconds + case
                  when sla_paused_at is not null
                    then extract(epoch from now() - sla_paused_at)::integer
                  else 0 end,
                sla_paused_at = null
              where id = ${input.ticketId}::uuid returning id, sla_policy_id`.execute(transaction);
            const ticket = updated.rows[0];
            if (!ticket) throw new Error('Ticket was not found');
            if (ticket.sla_policy_id) {
              const inserted = await sql<{ id: string }>`insert into tickets.sla_events (
                  tenant_id, ticket_id, event_type, dedupe_key, metadata
                ) values (
                  ${tenantId}::uuid, ${input.ticketId}::uuid, 'RESOLUTION_MET',
                  'resolution-met', '{}'::jsonb
                ) on conflict (tenant_id, ticket_id, dedupe_key) do nothing
                returning id`.execute(transaction);
              if (inserted.rows[0]) {
                await sql`insert into platform.outbox_events (
                    tenant_id, event_type, source, actor_type, resource_type, resource_id,
                    data, dedupe_key
                  ) values (
                    ${tenantId}::uuid, 'tickets.sla.resolution_met', 'automation', 'SERVICE',
                    'ticket', ${input.ticketId}, '{}'::jsonb,
                    ${`tickets:sla:${input.ticketId}:resolution-met`}
                  )`.execute(transaction);
              }
            }
            return { ticketId: input.ticketId, status: 'RESOLVED' };
          },
        },
      };
    }
    case 'messaging.conversation.assign': {
      const input = z
        .object({ conversationId: uuidSchema, assigneeId: uuidSchema })
        .parse(rawInputs);
      return {
        input: { conversationId: input.conversationId, assigneeId: input.assigneeId },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'messaging.conversation', id: input.conversationId }),
          event: { type: 'messaging.conversation.assigned', data: (_input, result) => result },
          audit: { afterState: (_input, result) => result },
          execute: async (transaction) => {
            const updated = await sql<{ id: string }>`update messaging.conversations
              set assigned_to = ${input.assigneeId}::uuid
              where id = ${input.conversationId}::uuid
                and exists (
                  select 1 from identity.memberships
                  where user_id = ${input.assigneeId}::uuid and status = 'ACTIVE'
                )
              returning id`.execute(transaction);
            if (!updated.rows[0]) {
              throw new Error('Conversation or active tenant assignee was not found');
            }
            return { conversationId: input.conversationId, assigneeId: input.assigneeId };
          },
        },
      };
    }
    case 'messaging.conversation.close': {
      const input = z.object({ conversationId: uuidSchema }).parse(rawInputs);
      return {
        input: { conversationId: input.conversationId, status: 'CLOSED' },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'messaging.conversation', id: input.conversationId }),
          event: { type: 'messaging.conversation.closed', data: (_input, result) => result },
          audit: { afterState: (_input, result) => result },
          execute: async (transaction) => {
            const updated = await sql<{ id: string }>`update messaging.conversations
              set status = 'CLOSED'
              where id = ${input.conversationId}::uuid returning id`.execute(transaction);
            if (!updated.rows[0]) throw new Error('Conversation not found');
            return { conversationId: input.conversationId, status: 'CLOSED' };
          },
        },
      };
    }
    case 'sales.lead.qualify': {
      const input = z
        .object({
          leadId: uuidSchema,
          score: z.number().int().min(0).max(100),
          grade: z.enum(['UNKNOWN', 'COLD', 'WARM', 'HOT']),
          status: z.enum(['QUALIFYING', 'QUALIFIED', 'DISQUALIFIED']),
          disqualificationReason: z.string().trim().min(1).max(1000).optional(),
        })
        .parse(rawInputs);
      if (input.status === 'DISQUALIFIED' && !input.disqualificationReason) {
        throw new Error('Disqualified lead requires a reason');
      }
      return {
        input: {
          score: input.score,
          grade: input.grade,
          status: input.status,
          ...(input.disqualificationReason
            ? { disqualificationReason: input.disqualificationReason }
            : {}),
        },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'sales.lead', id: input.leadId }),
          event: {
            type: 'sales.lead.qualification_updated',
            data: () => ({ leadId: input.leadId, status: input.status, score: input.score }),
          },
          audit: {
            afterState: () => ({
              leadId: input.leadId,
              score: input.score,
              grade: input.grade,
              status: input.status,
            }),
          },
          execute: async (transaction) => {
            const result = await sql<{ id: string }>`update sales.leads
              set score = ${input.score},
                  qualification_grade = ${input.grade},
                  status = ${input.status},
                  disqualification_reason = ${input.status === 'DISQUALIFIED' ? (input.disqualificationReason ?? null) : null},
                  qualified_at = ${input.status === 'QUALIFIED' ? new Date() : null},
                  updated_at = now()
              where id = ${input.leadId}::uuid and status <> 'CONVERTED'
              returning id`.execute(transaction);
            if (!result.rows[0]) throw new Error('Mutable sales lead was not found');
            return { leadId: input.leadId, status: input.status, score: input.score };
          },
        },
      };
    }
    case 'tickets.sla_policy.archive': {
      const input = z.object({ slaPolicyId: uuidSchema }).parse(rawInputs);
      return {
        input: { slaPolicyId: input.slaPolicyId },
        definition: {
          action: action.key,
          permission: action.permission,
          risk: action.risk,
          resource: () => ({ type: 'ticket_sla_policy', id: input.slaPolicyId }),
          event: { type: 'tickets.sla_policy.archived', data: (_input, result) => result },
          audit: { afterState: (_input, result) => ({ ...result, active: false }) },
          execute: async (transaction) => {
            const archived = await sql<{ id: string }>`update tickets.sla_policies
              set active = false
              where id = ${input.slaPolicyId}::uuid and active returning id`.execute(transaction);
            if (!archived.rows[0]) throw new Error('Active SLA policy was not found');
            return { slaPolicyId: input.slaPolicyId };
          },
        },
      };
    }
    default:
      throw new Error(`Action "${action.key}" is not allowlisted and was not executed.`);
  }
}

/**
 * Executes one automation action through CommandExecutor. HIGH-risk actions
 * surface as `approval_required` (the executor has persisted a digest-bound
 * approval request for the automation service identity); nothing executes
 * until the run resumes with a decided approval id. The per-step idempotency
 * key makes a crash/replay of the same step return the stored result instead
 * of duplicating the canonical command.
 */
export async function executeAutomationAction(input: {
  commands: CommandExecutor;
  context: TenantRequestContext;
  actionKey: string;
  inputs: Record<string, unknown>;
  runId: string;
  stepKey: string;
  approvalId?: string;
}): Promise<AutomationActionOutcome> {
  const action = automationAction(input.actionKey);
  if (!action) {
    throw new Error(`Action "${input.actionKey}" is not allowlisted and was not executed.`);
  }
  const { definition, input: commandInput } = automationCommandDefinition(
    action,
    input.inputs,
    input.context.tenantId,
  );
  try {
    const outcome = await input.commands.execute(definition, {
      context: input.context,
      input: commandInput,
      idempotencyKey: `automation:${input.runId}:${input.stepKey}`,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    });
    return { kind: 'completed', result: outcome.result };
  } catch (error) {
    if (error instanceof ApprovalRequiredError) {
      return { kind: 'approval_required', approvalId: error.approval.approvalId };
    }
    throw error;
  }
}
