import { randomUUID } from 'node:crypto';
import {
  assertValidTimezone,
  campaignAudienceSnapshotHash,
  campaignChannelSchema,
  campaignRecipientKey,
  campaignWorkflowId,
  evaluateCampaignEligibility,
  isWithinSendWindow,
  type CampaignChannel,
} from '@platform/campaigns';
import {
  CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { approvalActionDigest, type ApprovalAction } from '@platform/contracts';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import { z } from 'zod';
import { MessagingService } from './messaging.service.js';

const uuidSchema = z.string().uuid();
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u);

const audienceInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  segmentId: uuidSchema.optional(),
  customerIds: z.array(uuidSchema).max(10000).default([]),
});
const campaignInputSchema = z.object({
  audienceId: uuidSchema,
  templateId: uuidSchema.optional(),
  name: z.string().trim().min(1).max(240),
  channel: campaignChannelSchema,
  messageBody: z.string().trim().min(1).max(20000),
  timezone: z.string().trim().min(1).max(100).default('Africa/Cairo'),
  sendWindowStart: timeSchema.default('09:00'),
  sendWindowEnd: timeSchema.default('21:00'),
  batchSize: z.number().int().min(1).max(10000).default(100),
  rateLimitPerMinute: z.number().int().min(1).max(100000).default(60),
  attributionWindowHours: z.number().int().min(1).max(2160).default(168),
  costPerRecipientMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  currencyCode: z
    .string()
    .regex(/^[A-Z]{3}$/u)
    .default('EGP'),
});
const suppressionInputSchema = z.object({
  customerId: uuidSchema,
  channel: campaignChannelSchema,
  reason: z.string().trim().min(1).max(1000),
  expiresAt: z.string().datetime().optional(),
});
const scheduleInputSchema = z.object({
  campaignId: uuidSchema,
  scheduledAt: z.string().datetime(),
});
const campaignOperationSchema = z.object({ campaignId: uuidSchema });
const approvalRequestSchema = z.object({
  campaignId: uuidSchema,
  operation: z.enum(['launch', 'pause', 'resume', 'cancel']),
});
const attributionInputSchema = z.object({
  campaignId: uuidSchema,
  orderId: uuidSchema,
  recipientId: uuidSchema.optional(),
});

export type CampaignAudienceInput = z.input<typeof audienceInputSchema>;
export type CampaignInput = z.input<typeof campaignInputSchema>;
export type CampaignSuppressionInput = z.input<typeof suppressionInputSchema>;
export type CampaignScheduleInput = z.input<typeof scheduleInputSchema>;
export type CampaignApprovalRequestInput = z.input<typeof approvalRequestSchema>;
export type CampaignAttributionInput = z.input<typeof attributionInputSchema>;

export class CampaignsInvariantError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CampaignsInvariantError';
  }
}

const OPERATIONS = {
  launch: { action: 'campaigns.campaign.launch', permission: 'campaigns.send' },
  pause: { action: 'campaigns.campaign.pause', permission: 'campaigns.stop' },
  resume: { action: 'campaigns.campaign.resume', permission: 'campaigns.send' },
  cancel: { action: 'campaigns.campaign.cancel', permission: 'campaigns.stop' },
} as const;
type CampaignOperation = keyof typeof OPERATIONS;

interface CampaignRow {
  id: string;
  audience_id: string;
  template_id: string | null;
  name: string;
  channel: CampaignChannel;
  message_body: string;
  status: string;
  timezone: string;
  send_window_start: string;
  send_window_end: string;
  batch_size: number;
  rate_limit_per_minute: number;
  attribution_window_hours: number;
  cost_per_recipient_minor: string;
  currency_code: string;
  scheduled_at: Date | null;
}

export class CampaignsService {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly messaging: MessagingService,
  ) {}

  public async dashboard(context: TenantRequestContext) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const [audiences, campaigns, suppressions, attributions] = await Promise.all([
        sql<{
          id: string;
          name: string;
          description: string | null;
          segment_id: string | null;
          status: string;
          member_count: string;
        }>`select audience.id, audience.name, audience.description, audience.segment_id,
             audience.status, count(member.customer_id)::text as member_count
           from campaigns.audiences audience
           left join campaigns.audience_members member
             on member.tenant_id = audience.tenant_id and member.audience_id = audience.id
           group by audience.id
           order by audience.updated_at desc, audience.id
           limit 200`.execute(transaction),
        sql<{
          id: string;
          audience_id: string;
          audience_name: string;
          template_id: string | null;
          name: string;
          channel: string;
          status: string;
          timezone: string;
          send_window_start: string;
          send_window_end: string;
          batch_size: number;
          rate_limit_per_minute: number;
          scheduled_at: Date | null;
          launched_at: Date | null;
          run_id: string | null;
          run_status: string | null;
          total_recipients: number | null;
          eligible_recipients: number | null;
          suppressed_recipients: number | null;
          queued_count: string;
          delivered_count: string;
          read_count: string;
          failed_count: string;
          pending_count: string;
        }>`select campaign.id, campaign.audience_id, audience.name as audience_name,
             campaign.template_id, campaign.name, campaign.channel, campaign.status,
             campaign.timezone, campaign.send_window_start::text as send_window_start,
             campaign.send_window_end::text as send_window_end, campaign.batch_size,
             campaign.rate_limit_per_minute, campaign.scheduled_at, campaign.launched_at,
             run.id as run_id, run.status as run_status, run.total_recipients,
             run.eligible_recipients, run.suppressed_recipients,
             count(recipient.id) filter (where recipient.status = 'QUEUED')::text as queued_count,
             count(recipient.id) filter (where recipient.status in ('DELIVERED', 'READ'))::text as delivered_count,
             count(recipient.id) filter (where recipient.status = 'READ')::text as read_count,
             count(recipient.id) filter (where recipient.status = 'FAILED')::text as failed_count,
             count(recipient.id) filter (where recipient.status in ('PENDING', 'RESERVED'))::text as pending_count
           from campaigns.campaigns campaign
           join campaigns.audiences audience
             on audience.tenant_id = campaign.tenant_id and audience.id = campaign.audience_id
           left join campaigns.runs run
             on run.tenant_id = campaign.tenant_id and run.campaign_id = campaign.id
             and run.sequence = (
               select max(latest.sequence) from campaigns.runs latest
               where latest.tenant_id = campaign.tenant_id and latest.campaign_id = campaign.id
             )
           left join campaigns.recipients recipient
             on recipient.tenant_id = run.tenant_id and recipient.run_id = run.id
           group by campaign.id, audience.name, run.id
           order by campaign.updated_at desc, campaign.id
           limit 200`.execute(transaction),
        sql<{
          id: string;
          customer_id: string;
          customer_name: string | null;
          channel: string;
          reason: string;
          expires_at: Date | null;
        }>`select suppression.id, suppression.customer_id,
             customer.display_name as customer_name, suppression.channel,
             suppression.reason, suppression.expires_at
           from campaigns.suppressions suppression
           join crm.customers customer
             on customer.tenant_id = suppression.tenant_id
             and customer.id = suppression.customer_id
           where suppression.lifted_at is null
             and (suppression.expires_at is null or suppression.expires_at > now())
           order by suppression.created_at desc
           limit 200`.execute(transaction),
        sql<{
          campaign_id: string;
          conversions: string;
          attributed_value_minor: string;
          currency_code: string;
        }>`select campaign_id, count(*)::text as conversions,
             coalesce(sum(attributed_value_minor), 0)::text as attributed_value_minor,
             currency_code
           from campaigns.attributions
           group by campaign_id, currency_code`.execute(transaction),
      ]);
      return {
        audiences: audiences.rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          segmentId: row.segment_id,
          status: row.status,
          memberCount: Number(row.member_count),
        })),
        campaigns: campaigns.rows.map((row) => ({
          id: row.id,
          audienceId: row.audience_id,
          audienceName: row.audience_name,
          templateId: row.template_id,
          name: row.name,
          channel: row.channel,
          status: row.status,
          timezone: row.timezone,
          sendWindowStart: row.send_window_start,
          sendWindowEnd: row.send_window_end,
          batchSize: row.batch_size,
          rateLimitPerMinute: row.rate_limit_per_minute,
          scheduledAt: row.scheduled_at?.toISOString() ?? null,
          launchedAt: row.launched_at?.toISOString() ?? null,
          runId: row.run_id,
          runStatus: row.run_status,
          totalRecipients: row.total_recipients ?? 0,
          eligibleRecipients: row.eligible_recipients ?? 0,
          suppressedRecipients: row.suppressed_recipients ?? 0,
          queuedCount: Number(row.queued_count),
          deliveredCount: Number(row.delivered_count),
          readCount: Number(row.read_count),
          failedCount: Number(row.failed_count),
          pendingCount: Number(row.pending_count),
          conversions: Number(
            attributions.rows.find((item) => item.campaign_id === row.id)?.conversions ?? '0',
          ),
          attributedValueMinor:
            attributions.rows.find((item) => item.campaign_id === row.id)?.attributed_value_minor ??
            '0',
        })),
        suppressions: suppressions.rows.map((row) => ({
          id: row.id,
          customerId: row.customer_id,
          customerName: row.customer_name,
          channel: row.channel,
          reason: row.reason,
          expiresAt: row.expires_at?.toISOString() ?? null,
        })),
      };
    });
  }

  public async createAudience(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignAudienceInput,
  ): Promise<CommandResult<{ audienceId: string; memberCount: number }>> {
    const validated = audienceInputSchema.parse(input);
    const customerIds = [...new Set(validated.customerIds)];
    const audienceId = randomUUID();
    return this.commands.execute(
      {
        action: 'campaigns.audience.create',
        permission: 'campaigns.audiences.manage',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.audience', id: audienceId }),
        event: {
          type: 'campaigns.audience.created',
          data: () => ({ audienceId, memberCount: customerIds.length }),
          dedupeKey: () => `campaigns:audience:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          if (validated.segmentId) {
            const segment = await sql<{ id: string }>`select id from crm.segments
              where id = ${validated.segmentId}::uuid and status = 'ACTIVE'`.execute(transaction);
            if (!segment.rows[0])
              throw new CampaignsInvariantError('Active CRM segment was not found');
          }
          await sql`insert into campaigns.audiences (
              id, tenant_id, name, description, segment_id, created_by_user_id
            ) values (
              ${audienceId}::uuid, ${context.tenantId}::uuid, ${validated.name},
              ${validated.description ?? null}, ${validated.segmentId ?? null}::uuid,
              ${context.actorId}::uuid
            )`.execute(transaction);
          for (const customerId of customerIds) {
            await this.assertActiveCustomer(transaction, customerId);
            await sql`insert into campaigns.audience_members (
                tenant_id, audience_id, customer_id, source, added_by_user_id
              ) values (
                ${context.tenantId}::uuid, ${audienceId}::uuid, ${customerId}::uuid,
                'MANUAL', ${context.actorId}::uuid
              ) on conflict do nothing`.execute(transaction);
          }
          return { audienceId, memberCount: customerIds.length };
        },
      },
      { context, input: { ...validated, customerIds }, idempotencyKey },
    );
  }

  public async createCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignInput,
  ): Promise<CommandResult<{ campaignId: string; status: 'DRAFT' }>> {
    const validated = campaignInputSchema.parse(input);
    assertValidTimezone(validated.timezone);
    if (validated.sendWindowEnd <= validated.sendWindowStart)
      throw new CampaignsInvariantError('Send window end must be after its start');
    const campaignId = randomUUID();
    return this.commands.execute(
      {
        action: 'campaigns.campaign.create',
        permission: 'campaigns.create',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.campaign', id: campaignId }),
        event: {
          type: 'campaigns.campaign.created',
          data: () => ({ campaignId, channel: validated.channel }),
          dedupeKey: () => `campaigns:campaign:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const audience = await sql<{ id: string }>`select id from campaigns.audiences
            where id = ${validated.audienceId}::uuid and status = 'ACTIVE'`.execute(transaction);
          if (!audience.rows[0])
            throw new CampaignsInvariantError('Active campaign audience was not found');
          if (validated.templateId) {
            const template = await sql<{ id: string; channel: string | null }>`
              select id, channel from messaging.templates
              where id = ${validated.templateId}::uuid and status = 'ACTIVE'`.execute(transaction);
            const row = template.rows[0];
            if (!row) throw new CampaignsInvariantError('Active message template was not found');
            if (row.channel && row.channel !== validated.channel)
              throw new CampaignsInvariantError('Template channel does not match the campaign');
          }
          await sql`insert into campaigns.campaigns (
              id, tenant_id, audience_id, template_id, name, channel, message_body,
              timezone, send_window_start, send_window_end, batch_size,
              rate_limit_per_minute, attribution_window_hours,
              cost_per_recipient_minor, currency_code, created_by_user_id
            ) values (
              ${campaignId}::uuid, ${context.tenantId}::uuid, ${validated.audienceId}::uuid,
              ${validated.templateId ?? null}::uuid, ${validated.name}, ${validated.channel},
              ${validated.messageBody}, ${validated.timezone},
              ${validated.sendWindowStart}::time, ${validated.sendWindowEnd}::time,
              ${validated.batchSize}, ${validated.rateLimitPerMinute},
              ${validated.attributionWindowHours}, ${validated.costPerRecipientMinor},
              ${validated.currencyCode}, ${context.actorId}::uuid
            )`.execute(transaction);
          await this.timeline(transaction, context, campaignId, null, 'campaigns.created', {
            channel: validated.channel,
          });
          return { campaignId, status: 'DRAFT' as const };
        },
      },
      { context, input: validated, idempotencyKey },
    );
  }

  public async addSuppression(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignSuppressionInput,
  ): Promise<CommandResult<{ suppressionId: string }>> {
    const validated = suppressionInputSchema.parse(input);
    const suppressionId = randomUUID();
    return this.commands.execute(
      {
        action: 'campaigns.suppression.create',
        permission: 'campaigns.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'crm.customer', id: validated.customerId }),
        event: {
          type: 'campaigns.suppression.created',
          data: () => ({ suppressionId, channel: validated.channel }),
          dedupeKey: () => `campaigns:suppression:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          await this.assertActiveCustomer(transaction, validated.customerId);
          const inserted = await sql<{ id: string }>`insert into campaigns.suppressions (
              id, tenant_id, customer_id, channel, reason, expires_at, created_by_user_id
            ) values (
              ${suppressionId}::uuid, ${context.tenantId}::uuid, ${validated.customerId}::uuid,
              ${validated.channel}, ${validated.reason},
              ${validated.expiresAt ? new Date(validated.expiresAt) : null},
              ${context.actorId}::uuid
            ) on conflict do nothing returning id`.execute(transaction);
          if (!inserted.rows[0])
            throw new CampaignsInvariantError(
              'An active suppression already exists for this customer and channel',
            );
          return { suppressionId };
        },
      },
      { context, input: validated, idempotencyKey },
    );
  }

  /**
   * Freezes the audience into an immutable recipient snapshot and schedules
   * the run. Consent/suppression/conversation eligibility is decided here
   * and re-checked at dispatch; excluded recipients stay as evidence rows.
   */
  public async scheduleCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignScheduleInput,
  ): Promise<
    CommandResult<{
      campaignId: string;
      runId: string;
      workflowId: string;
      totalRecipients: number;
      eligibleRecipients: number;
      suppressedRecipients: number;
    }>
  > {
    const validated = scheduleInputSchema.parse(input);
    const runId = randomUUID();
    const workflowId = campaignWorkflowId(context.tenantId, runId);
    return this.commands.execute(
      {
        action: 'campaigns.campaign.schedule',
        permission: 'campaigns.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.campaign', id: validated.campaignId }),
        event: {
          type: 'campaigns.campaign.scheduled',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:schedule:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const campaign = await this.lockCampaign(transaction, validated.campaignId);
          if (campaign.status !== 'DRAFT')
            throw new CampaignsInvariantError('Only a draft campaign can be scheduled');
          const members = await sql<{
            customer_id: string;
            customer_status: string;
            consent_status: string | null;
            suppressed_until: Date | null;
            campaign_suppressed: boolean;
            conversation_id: string | null;
            contact_point_id: string | null;
          }>`select member.customer_id, customer.status as customer_status,
               preference.status as consent_status, preference.suppressed_until,
               exists (
                 select 1 from campaigns.suppressions suppression
                 where suppression.tenant_id = member.tenant_id
                   and suppression.customer_id = member.customer_id
                   and suppression.channel = ${campaign.channel}
                   and suppression.lifted_at is null
                   and (suppression.expires_at is null or suppression.expires_at > now())
               ) as campaign_suppressed,
               conversation.id as conversation_id,
               contact.id as contact_point_id
             from (
               select audience_member.tenant_id, audience_member.customer_id
               from campaigns.audience_members audience_member
               where audience_member.audience_id = ${campaign.audience_id}::uuid
               union
               select segment_member.tenant_id, segment_member.customer_id
               from campaigns.audiences audience
               join crm.segment_memberships segment_member
                 on segment_member.tenant_id = audience.tenant_id
                 and segment_member.segment_id = audience.segment_id
               where audience.id = ${campaign.audience_id}::uuid
                 and (segment_member.expires_at is null or segment_member.expires_at > now())
             ) member
             join crm.customers customer
               on customer.tenant_id = member.tenant_id and customer.id = member.customer_id
             left join crm.communication_preferences preference
               on preference.tenant_id = member.tenant_id
               and preference.customer_id = member.customer_id
               and preference.channel = ${campaign.channel}
             left join lateral (
               select candidate.id from messaging.conversations candidate
               where candidate.tenant_id = member.tenant_id
                 and candidate.customer_id = member.customer_id
                 and candidate.channel = ${campaign.channel}
                 and candidate.status <> 'CLOSED'
                 and candidate.connection_id is not null
                 and candidate.provider_conversation_id is not null
               order by candidate.last_message_at desc nulls last, candidate.created_at desc
               limit 1
             ) conversation on true
             left join lateral (
               select candidate.id from crm.contact_points candidate
               where candidate.tenant_id = member.tenant_id
                 and candidate.customer_id = member.customer_id
                 and candidate.channel = ${campaign.channel}
                 and candidate.status = 'ACTIVE'
               order by candidate.is_primary desc, candidate.is_verified desc, candidate.created_at
               limit 1
             ) contact on true
             order by member.customer_id`.execute(transaction);
          if (members.rows.length === 0)
            throw new CampaignsInvariantError('Campaign audience has no members to freeze');

          const now = new Date();
          const evaluated = members.rows.map((member) => ({
            member,
            key: campaignRecipientKey({
              tenantId: context.tenantId,
              runId,
              customerId: member.customer_id,
              channel: campaign.channel,
            }),
            decision: evaluateCampaignEligibility({
              customerStatus: member.customer_status,
              consentStatus: member.consent_status,
              consentSuppressedUntil: member.suppressed_until,
              campaignSuppressed: member.campaign_suppressed,
              hasDispatchableConversation: member.conversation_id !== null,
              now,
            }),
          }));
          const eligible = evaluated.filter((item) => item.decision.eligible);
          const sequence = await sql<{ next: number }>`select coalesce(max(sequence), 0) + 1 as next
            from campaigns.runs where campaign_id = ${campaign.id}::uuid`.execute(transaction);

          await sql`insert into campaigns.runs (
              id, tenant_id, campaign_id, sequence, status, scheduled_at,
              audience_snapshot_hash, total_recipients, eligible_recipients,
              suppressed_recipients, temporal_workflow_id
            ) values (
              ${runId}::uuid, ${context.tenantId}::uuid, ${campaign.id}::uuid,
              ${sequence.rows[0]?.next ?? 1}, 'SCHEDULED', ${new Date(validated.scheduledAt)},
              ${campaignAudienceSnapshotHash(evaluated.map((item) => item.key))},
              ${evaluated.length}, ${eligible.length},
              ${evaluated.length - eligible.length}, ${workflowId}
            )`.execute(transaction);

          let eligibleIndex = 0;
          for (const item of evaluated) {
            const batchNumber = item.decision.eligible
              ? Math.floor(eligibleIndex++ / campaign.batch_size) + 1
              : 1;
            await sql`insert into campaigns.recipients (
                tenant_id, run_id, campaign_id, customer_id, contact_point_id,
                conversation_id, channel, recipient_key, consent_status_snapshot,
                status, suppression_code, batch_number
              ) values (
                ${context.tenantId}::uuid, ${runId}::uuid, ${campaign.id}::uuid,
                ${item.member.customer_id}::uuid, ${item.member.contact_point_id}::uuid,
                ${item.member.conversation_id}::uuid, ${campaign.channel}, ${item.key},
                ${item.member.consent_status ?? 'UNKNOWN'},
                ${item.decision.eligible ? 'PENDING' : item.decision.status},
                ${item.decision.eligible ? null : item.decision.code},
                ${batchNumber}
              )`.execute(transaction);
          }
          await sql`update campaigns.campaigns
            set status = 'SCHEDULED', scheduled_at = ${new Date(validated.scheduledAt)},
                updated_at = now()
            where id = ${campaign.id}::uuid`.execute(transaction);
          await this.timeline(transaction, context, campaign.id, runId, 'campaigns.scheduled', {
            totalRecipients: evaluated.length,
            eligibleRecipients: eligible.length,
            suppressedRecipients: evaluated.length - eligible.length,
            workflowId,
          });
          return {
            campaignId: campaign.id,
            runId,
            workflowId,
            totalRecipients: evaluated.length,
            eligibleRecipients: eligible.length,
            suppressedRecipients: evaluated.length - eligible.length,
          };
        },
      },
      { context, input: validated, idempotencyKey },
    );
  }

  /**
   * Creates the approval request for a HIGH-risk campaign operation. The
   * digest binds the exact action/permission/resource/input the command
   * will execute, following the existing ApprovalService pattern.
   */
  public async requestApproval(context: TenantRequestContext, input: CampaignApprovalRequestInput) {
    const validated = approvalRequestSchema.parse(input);
    const operation =
      validated.operation === 'launch'
        ? OPERATIONS.launch
        : validated.operation === 'pause'
          ? OPERATIONS.pause
          : validated.operation === 'resume'
            ? OPERATIONS.resume
            : OPERATIONS.cancel;
    if (!context.permissions.includes(operation.permission))
      throw new CampaignsInvariantError(`${operation.permission} permission is required`);
    const action: ApprovalAction = {
      action: operation.action,
      permission: operation.permission,
      risk: 'HIGH',
      resource: {
        type: 'campaigns.campaign',
        id: validated.campaignId,
        tenantId: context.tenantId,
      },
      input: { campaignId: validated.campaignId },
    };
    const digest = approvalActionDigest(action);
    return withTenantTransaction(this.database, context, async (transaction) => {
      const campaign = await sql<{ id: string; status: string }>`select id, status
        from campaigns.campaigns where id = ${validated.campaignId}::uuid`.execute(transaction);
      if (!campaign.rows[0]) throw new CampaignsInvariantError('Campaign was not found');
      const result = await sql<{ id: string; status: string; expires_at: Date }>`
        insert into policy.approval_requests (
          id, tenant_id, requested_by, action, permission, risk, resource_type, resource_id,
          action_digest, request_snapshot, policy_reason, status, expires_at
        ) values (
          ${randomUUID()}::uuid, ${context.tenantId}::uuid, ${context.actorId}::uuid,
          ${action.action}, ${action.permission}, ${action.risk}, ${action.resource.type},
          ${action.resource.id}, ${digest}, ${JSON.stringify(action)}::jsonb,
          'approval_required', 'REQUESTED', now() + interval '24 hours'
        ) on conflict (tenant_id, action_digest, status) do update set updated_at = now()
        returning id, status, expires_at`.execute(transaction);
      const approval = result.rows[0];
      if (!approval) throw new CampaignsInvariantError('Approval request could not be stored');
      await sql`insert into platform.audit_log (
          tenant_id, actor_type, actor_id, action, resource_type, resource_id,
          request_id, correlation_id, metadata
        ) values (
          ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
          'policy.approval.request', ${action.resource.type}, ${action.resource.id},
          ${context.requestId}, ${context.correlationId},
          ${JSON.stringify({ approvalId: approval.id, actionDigest: digest })}::jsonb
        )`.execute(transaction);
      return {
        approvalId: approval.id,
        status: approval.status,
        expiresAt: approval.expires_at.toISOString(),
        operation: validated.operation,
      };
    });
  }

  public async launchCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    approvalId?: string,
  ) {
    return this.operation(context, idempotencyKey, 'launch', campaignId, approvalId);
  }

  public async pauseCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    approvalId?: string,
  ) {
    return this.operation(context, idempotencyKey, 'pause', campaignId, approvalId);
  }

  public async resumeCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    approvalId?: string,
  ) {
    return this.operation(context, idempotencyKey, 'resume', campaignId, approvalId);
  }

  public async cancelCampaign(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    approvalId?: string,
  ) {
    return this.operation(context, idempotencyKey, 'cancel', campaignId, approvalId);
  }

  private async operation(
    context: TenantRequestContext,
    idempotencyKey: string,
    operation: CampaignOperation,
    campaignIdInput: string,
    approvalId?: string,
  ): Promise<CommandResult<{ campaignId: string; runId: string; status: string }>> {
    const { campaignId } = campaignOperationSchema.parse({ campaignId: campaignIdInput });
    const definition =
      operation === 'launch'
        ? OPERATIONS.launch
        : operation === 'pause'
          ? OPERATIONS.pause
          : operation === 'resume'
            ? OPERATIONS.resume
            : OPERATIONS.cancel;
    return this.commands.execute(
      {
        action: definition.action,
        permission: definition.permission,
        risk: 'HIGH',
        resource: () => ({ type: 'campaigns.campaign', id: campaignId }),
        event: {
          type: `campaigns.campaign.${operation === 'launch' ? 'launched' : operation === 'pause' ? 'paused' : operation === 'resume' ? 'resumed' : 'cancelled'}`,
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:${operation}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const campaign = await this.lockCampaign(transaction, campaignId);
          const run = await this.lockOpenRun(transaction, campaignId);
          if (!run) throw new CampaignsInvariantError('Open campaign run was not found');
          const now = new Date();
          if (operation === 'launch') {
            if (campaign.status !== 'SCHEDULED' || run.status !== 'SCHEDULED')
              throw new CampaignsInvariantError('Only a scheduled campaign can launch');
            if (run.scheduled_at > now)
              throw new CampaignsInvariantError('Campaign is not due to launch yet');
            this.assertSendWindow(campaign, now);
            await sql`update campaigns.runs
              set status = 'RUNNING', started_at = now(), updated_at = now()
              where id = ${run.id}::uuid`.execute(transaction);
            await sql`update campaigns.campaigns
              set status = 'RUNNING', launched_at = now(), updated_at = now()
              where id = ${campaignId}::uuid`.execute(transaction);
            await this.recordUsage(transaction, context, {
              meterKey: 'campaigns.run.launched',
              unit: 'run',
              quantity: 1,
              campaignId,
              sourceId: run.id,
              idempotencyKey: `campaigns:launch:${run.id}`,
              channel: campaign.channel,
            });
          } else if (operation === 'pause') {
            if (!['SCHEDULED', 'RUNNING'].includes(campaign.status))
              throw new CampaignsInvariantError('Only a scheduled or running campaign can pause');
            await sql`update campaigns.runs set status = 'PAUSED', updated_at = now()
              where id = ${run.id}::uuid`.execute(transaction);
            await sql`update campaigns.campaigns
              set status = 'PAUSED', paused_at = now(), updated_at = now()
              where id = ${campaignId}::uuid`.execute(transaction);
          } else if (operation === 'resume') {
            if (campaign.status !== 'PAUSED' || run.status !== 'PAUSED')
              throw new CampaignsInvariantError('Only a paused campaign can resume');
            const nextStatus = run.started_at ? 'RUNNING' : 'SCHEDULED';
            if (nextStatus === 'RUNNING') this.assertSendWindow(campaign, now);
            await sql`update campaigns.runs set status = ${nextStatus}, updated_at = now()
              where id = ${run.id}::uuid`.execute(transaction);
            await sql`update campaigns.campaigns
              set status = ${nextStatus}, paused_at = null, updated_at = now()
              where id = ${campaignId}::uuid`.execute(transaction);
          } else {
            if (['COMPLETED', 'CANCELLED'].includes(campaign.status))
              throw new CampaignsInvariantError('Campaign is already terminal');
            await sql`update campaigns.recipients
              set status = 'CANCELLED', updated_at = now()
              where run_id = ${run.id}::uuid and status in ('PENDING', 'RESERVED')`.execute(
              transaction,
            );
            await sql`update campaigns.runs
              set status = 'CANCELLED', finished_at = now(), updated_at = now()
              where id = ${run.id}::uuid`.execute(transaction);
            await sql`update campaigns.campaigns
              set status = 'CANCELLED', cancelled_at = now(), updated_at = now()
              where id = ${campaignId}::uuid`.execute(transaction);
          }
          const status =
            operation === 'launch'
              ? 'RUNNING'
              : operation === 'pause'
                ? 'PAUSED'
                : operation === 'cancel'
                  ? 'CANCELLED'
                  : run.started_at
                    ? 'RUNNING'
                    : 'SCHEDULED';
          await this.timeline(
            transaction,
            context,
            campaignId,
            run.id,
            `campaigns.${operation === 'launch' ? 'launched' : operation === 'pause' ? 'paused' : operation === 'resume' ? 'resumed' : 'cancelled'}`,
            { status },
          );
          return { campaignId, runId: run.id, status };
        },
      },
      {
        context,
        input: { campaignId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  /**
   * Dispatches one bounded batch through canonical Messaging. Each
   * recipient is reserve -> messaging.send -> link with derived
   * idempotency keys, so a retry can never create a second message for
   * the same frozen recipient. Provider delivery itself stays with the
   * Messaging outbound worker; no connector is called here.
   */
  public async dispatchBatch(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignIdInput: string,
  ): Promise<{
    campaignId: string;
    queued: number;
    suppressed: number;
    failed: number;
    remaining: number;
  }> {
    const { campaignId } = campaignOperationSchema.parse({ campaignId: campaignIdInput });
    const plan = await withTenantTransaction(this.database, context, async (transaction) => {
      const campaign = await this.lockCampaign(transaction, campaignId);
      if (campaign.status !== 'RUNNING')
        throw new CampaignsInvariantError('Only a running campaign can dispatch');
      this.assertSendWindow(campaign, new Date());
      const run = await this.lockOpenRun(transaction, campaignId);
      if (!run || run.status !== 'RUNNING')
        throw new CampaignsInvariantError('Running campaign run was not found');
      const recent = await sql<{ queued: string }>`select count(*)::text as queued
        from campaigns.recipients
        where run_id = ${run.id}::uuid and queued_at > now() - interval '1 minute'`.execute(
        transaction,
      );
      const allowance = Math.max(
        0,
        Math.min(
          campaign.batch_size,
          campaign.rate_limit_per_minute - Number(recent.rows[0]?.queued ?? '0'),
        ),
      );
      const recipients =
        allowance === 0
          ? { rows: [] as Array<{ id: string }> }
          : await sql<{ id: string }>`select id from campaigns.recipients
              where run_id = ${run.id}::uuid and status in ('PENDING', 'RESERVED')
              order by batch_number, created_at, id
              limit ${allowance}`.execute(transaction);
      return {
        runId: run.id,
        body: campaign.message_body,
        recipientIds: recipients.rows.map((row) => row.id),
      };
    });

    let queued = 0;
    let suppressed = 0;
    let failed = 0;
    for (const recipientId of plan.recipientIds) {
      const reserved = await this.reserveRecipient(
        context,
        `${idempotencyKey}:recipient:${recipientId}:reserve`,
        campaignId,
        recipientId,
      );
      if (reserved.result.status === 'SUPPRESSED') {
        suppressed += 1;
        continue;
      }
      if (reserved.result.status !== 'RESERVED' || !reserved.result.conversationId) {
        failed += 1;
        continue;
      }
      try {
        const message = await this.messaging.send(
          context,
          `${idempotencyKey}:recipient:${recipientId}:message`,
          reserved.result.conversationId,
          plan.body,
        );
        await this.linkRecipient(
          context,
          `${idempotencyKey}:recipient:${recipientId}:link`,
          campaignId,
          recipientId,
          message.result.messageId,
        );
        queued += 1;
      } catch {
        // Ambiguous post-commit failure: recipient stays RESERVED and a
        // retry replays the same Messaging command instead of resending.
        failed += 1;
      }
    }

    const remaining = await withTenantTransaction(this.database, context, async (transaction) => {
      await this.maybeComplete(transaction, context, campaignId, plan.runId);
      const count = await sql<{ remaining: string }>`select count(*)::text as remaining
          from campaigns.recipients
          where run_id = ${plan.runId}::uuid and status in ('PENDING', 'RESERVED')`.execute(
        transaction,
      );
      return Number(count.rows[0]?.remaining ?? '0');
    });
    return { campaignId, queued, suppressed, failed, remaining };
  }

  private async reserveRecipient(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    recipientId: string,
  ): Promise<
    CommandResult<{ recipientId: string; status: string; conversationId: string | null }>
  > {
    return this.commands.execute(
      {
        action: 'campaigns.recipient.reserve',
        permission: 'campaigns.send',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.recipient', id: recipientId }),
        event: {
          type: 'campaigns.recipient.reserved',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:reserve:${recipientId}:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const response = await sql<{
            status: string;
            customer_id: string;
            channel: CampaignChannel;
            conversation_id: string | null;
            message_id: string | null;
            consent_status: string | null;
            suppressed_until: Date | null;
            campaign_suppressed: boolean;
            customer_status: string;
          }>`select recipient.status, recipient.customer_id, recipient.channel,
               recipient.conversation_id, recipient.message_id,
               preference.status as consent_status, preference.suppressed_until,
               exists (
                 select 1 from campaigns.suppressions suppression
                 where suppression.tenant_id = recipient.tenant_id
                   and suppression.customer_id = recipient.customer_id
                   and suppression.channel = recipient.channel
                   and suppression.lifted_at is null
                   and (suppression.expires_at is null or suppression.expires_at > now())
               ) as campaign_suppressed,
               customer.status as customer_status
             from campaigns.recipients recipient
             join crm.customers customer
               on customer.tenant_id = recipient.tenant_id
               and customer.id = recipient.customer_id
             left join crm.communication_preferences preference
               on preference.tenant_id = recipient.tenant_id
               and preference.customer_id = recipient.customer_id
               and preference.channel = recipient.channel
             where recipient.id = ${recipientId}::uuid
               and recipient.campaign_id = ${campaignId}::uuid
             for update of recipient`.execute(transaction);
          const row = response.rows[0];
          if (!row) throw new CampaignsInvariantError('Campaign recipient was not found');
          if (row.message_id || ['QUEUED', 'SENT', 'DELIVERED', 'READ'].includes(row.status))
            return { recipientId, status: row.status, conversationId: row.conversation_id };
          if (!['PENDING', 'RESERVED'].includes(row.status))
            return { recipientId, status: row.status, conversationId: null };
          // Consent is re-checked at dispatch time, not only at freeze.
          const decision = evaluateCampaignEligibility({
            customerStatus: row.customer_status,
            consentStatus: row.consent_status,
            consentSuppressedUntil: row.suppressed_until,
            campaignSuppressed: row.campaign_suppressed,
            hasDispatchableConversation: row.conversation_id !== null,
            now: new Date(),
          });
          if (!decision.eligible) {
            await sql`update campaigns.recipients
              set status = ${decision.status}, suppression_code = ${decision.code},
                  updated_at = now()
              where id = ${recipientId}::uuid`.execute(transaction);
            await this.recipientEvent(transaction, context, recipientId, decision.status, {
              code: decision.code,
              phase: 'dispatch',
            });
            return { recipientId, status: 'SUPPRESSED', conversationId: null };
          }
          await sql`update campaigns.recipients
            set status = 'RESERVED', reserved_at = now(),
                attempt_count = attempt_count + 1, updated_at = now()
            where id = ${recipientId}::uuid`.execute(transaction);
          return { recipientId, status: 'RESERVED', conversationId: row.conversation_id };
        },
      },
      { context, input: { campaignId, recipientId }, idempotencyKey },
    );
  }

  private async linkRecipient(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignId: string,
    recipientId: string,
    messageId: string,
  ): Promise<CommandResult<{ recipientId: string; status: 'QUEUED'; messageId: string }>> {
    return this.commands.execute(
      {
        action: 'campaigns.recipient.queue',
        permission: 'campaigns.send',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.recipient', id: recipientId }),
        event: {
          type: 'campaigns.recipient.queued',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:queued:${recipientId}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const campaign = await this.lockCampaign(transaction, campaignId);
          const updated = await sql<{ id: string }>`update campaigns.recipients recipient
            set status = 'QUEUED', message_id = ${messageId}::uuid, queued_at = now(),
                provider_cost_minor = ${Number(campaign.cost_per_recipient_minor)},
                updated_at = now()
            from messaging.messages message
            where recipient.id = ${recipientId}::uuid
              and recipient.campaign_id = ${campaignId}::uuid
              and recipient.status = 'RESERVED'
              and recipient.message_id is null
              and message.tenant_id = recipient.tenant_id
              and message.id = ${messageId}::uuid
              and message.conversation_id = recipient.conversation_id
              and message.direction = 'OUTBOUND'
              and message.body = ${campaign.message_body}
            returning recipient.id`.execute(transaction);
          if (!updated.rows[0]) {
            const existing = await sql<{ message_id: string | null; status: string }>`
              select message_id, status from campaigns.recipients
              where id = ${recipientId}::uuid`.execute(transaction);
            if (existing.rows[0]?.message_id !== messageId)
              throw new CampaignsInvariantError(
                'Canonical campaign message could not be linked to the recipient',
              );
          } else {
            await this.recipientEvent(transaction, context, recipientId, 'QUEUED', { messageId });
            await this.recordUsage(transaction, context, {
              meterKey: 'campaigns.recipient.queued',
              unit: 'recipient',
              quantity: 1,
              campaignId,
              sourceId: recipientId,
              idempotencyKey: `campaigns:queued:${recipientId}`,
              channel: campaign.channel,
            });
          }
          return { recipientId, status: 'QUEUED' as const, messageId };
        },
      },
      { context, input: { campaignId, recipientId, messageId }, idempotencyKey },
    );
  }

  /**
   * Pulls canonical Messaging delivery state into recipient receipts.
   * Provider webhooks update Messaging; Campaigns never invents receipts.
   */
  public async syncReceipts(
    context: TenantRequestContext,
    idempotencyKey: string,
    campaignIdInput: string,
  ): Promise<CommandResult<{ campaignId: string; updated: number }>> {
    const { campaignId } = campaignOperationSchema.parse({ campaignId: campaignIdInput });
    return this.commands.execute(
      {
        action: 'campaigns.receipts.sync',
        permission: 'campaigns.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'campaigns.campaign', id: campaignId }),
        event: {
          type: 'campaigns.receipts.synced',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:receipts:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          await this.lockCampaign(transaction, campaignId);
          const rows = await sql<{
            recipient_id: string;
            run_id: string;
            status: string;
            delivery_status: string;
            message_id: string;
            delivered_at: Date | null;
            last_delivery_error: string | null;
          }>`select recipient.id as recipient_id, recipient.run_id, recipient.status,
               message.delivery_status, message.id as message_id,
               message.delivered_at, message.last_delivery_error
             from campaigns.recipients recipient
             join messaging.messages message
               on message.tenant_id = recipient.tenant_id
               and message.id = recipient.message_id
             where recipient.campaign_id = ${campaignId}::uuid
               and recipient.status in ('QUEUED', 'SENT', 'DELIVERED')
             for update of recipient`.execute(transaction);
          let updated = 0;
          for (const row of rows.rows) {
            const next =
              row.delivery_status === 'READ'
                ? 'READ'
                : row.delivery_status === 'DELIVERED'
                  ? 'DELIVERED'
                  : row.delivery_status === 'SENT'
                    ? 'SENT'
                    : ['FAILED', 'DEAD_LETTER'].includes(row.delivery_status)
                      ? 'FAILED'
                      : null;
            if (!next || next === row.status) continue;
            await sql`update campaigns.recipients
              set status = ${next},
                  sent_at = case when ${next} in ('SENT', 'DELIVERED', 'READ')
                    then coalesce(sent_at, now()) else sent_at end,
                  delivered_at = case when ${next} in ('DELIVERED', 'READ')
                    then coalesce(${row.delivered_at}, delivered_at, now()) else delivered_at end,
                  read_at = case when ${next} = 'READ' then coalesce(read_at, now())
                    else read_at end,
                  failed_at = case when ${next} = 'FAILED' then coalesce(failed_at, now())
                    else failed_at end,
                  last_error = ${next === 'FAILED' ? row.last_delivery_error : null},
                  updated_at = now()
              where id = ${row.recipient_id}::uuid`.execute(transaction);
            await sql`insert into campaigns.recipient_events (
                tenant_id, recipient_id, event_type, provider_event_id, data
              ) values (
                ${context.tenantId}::uuid, ${row.recipient_id}::uuid, ${next},
                ${`message:${row.message_id}:${next}`},
                ${JSON.stringify({ messageId: row.message_id, source: 'messaging' })}::jsonb
              ) on conflict do nothing`.execute(transaction);
            updated += 1;
          }
          const run = await this.lockOpenRun(transaction, campaignId);
          if (run) await this.maybeComplete(transaction, context, campaignId, run.id);
          return { campaignId, updated };
        },
      },
      { context, input: { campaignId }, idempotencyKey },
    );
  }

  public async attributeConversion(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignAttributionInput,
  ): Promise<
    CommandResult<{
      attributionId: string;
      campaignId: string;
      orderId: string;
      valueMinor: string;
    }>
  > {
    const validated = attributionInputSchema.parse(input);
    const attributionId = randomUUID();
    return this.commands.execute(
      {
        action: 'campaigns.conversion.attribute',
        permission: 'campaigns.update',
        risk: 'MEDIUM',
        resource: () => ({ type: 'commerce.order', id: validated.orderId }),
        event: {
          type: 'campaigns.conversion.attributed',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:attribution:${validated.orderId}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const campaign = await this.lockCampaign(transaction, validated.campaignId);
          const existing = await sql<{
            id: string;
            attributed_value_minor: string;
          }>`select id, attributed_value_minor::text as attributed_value_minor
             from campaigns.attributions where order_id = ${validated.orderId}::uuid`.execute(
            transaction,
          );
          if (existing.rows[0]) {
            return {
              attributionId: existing.rows[0].id,
              campaignId: validated.campaignId,
              orderId: validated.orderId,
              valueMinor: existing.rows[0].attributed_value_minor,
            };
          }
          const order = await sql<{
            customer_id: string | null;
            status: string;
            total_minor: string;
            currency: string;
            placed_at: Date | null;
            created_at: Date;
          }>`select customer_id, status, total_minor::text as total_minor, currency,
               placed_at, created_at
             from commerce.orders where id = ${validated.orderId}::uuid for share`.execute(
            transaction,
          );
          const orderRow = order.rows[0];
          if (!orderRow?.customer_id)
            throw new CampaignsInvariantError('Attribution requires an order with a customer');
          if (orderRow.status === 'CANCELLED')
            throw new CampaignsInvariantError('Cancelled orders cannot be attributed');
          const orderAt = orderRow.placed_at ?? orderRow.created_at;
          const recipient = await sql<{ id: string; run_id: string }>`
            select id, run_id from campaigns.recipients
            where campaign_id = ${validated.campaignId}::uuid
              and customer_id = ${orderRow.customer_id}::uuid
              and status in ('QUEUED', 'SENT', 'DELIVERED', 'READ')
              and queued_at is not null
              and queued_at <= ${orderAt}
              and queued_at >= ${orderAt}::timestamptz
                - ${campaign.attribution_window_hours} * interval '1 hour'
              ${validated.recipientId ? sql`and id = ${validated.recipientId}::uuid` : sql``}
            order by queued_at desc, id
            limit 1`.execute(transaction);
          const recipientRow = recipient.rows[0];
          if (!recipientRow)
            throw new CampaignsInvariantError(
              'No dispatched campaign recipient is inside the attribution window',
            );
          await sql`insert into campaigns.attributions (
              id, tenant_id, campaign_id, run_id, recipient_id, customer_id,
              order_id, attributed_value_minor, currency_code
            ) values (
              ${attributionId}::uuid, ${context.tenantId}::uuid, ${validated.campaignId}::uuid,
              ${recipientRow.run_id}::uuid, ${recipientRow.id}::uuid,
              ${orderRow.customer_id}::uuid, ${validated.orderId}::uuid,
              ${Number(orderRow.total_minor)}, ${orderRow.currency}
            )`.execute(transaction);
          await this.timeline(
            transaction,
            context,
            validated.campaignId,
            recipientRow.run_id,
            'campaigns.conversion_attributed',
            { orderId: validated.orderId, valueMinor: orderRow.total_minor },
          );
          return {
            attributionId,
            campaignId: validated.campaignId,
            orderId: validated.orderId,
            valueMinor: orderRow.total_minor,
          };
        },
      },
      { context, input: validated, idempotencyKey },
    );
  }

  private assertSendWindow(campaign: CampaignRow, now: Date): void {
    if (
      !isWithinSendWindow({
        now,
        timezone: campaign.timezone,
        sendWindowStart: campaign.send_window_start,
        sendWindowEnd: campaign.send_window_end,
      })
    )
      throw new CampaignsInvariantError(
        `Outside the campaign send window (${campaign.send_window_start}-${campaign.send_window_end} ${campaign.timezone})`,
      );
  }

  private async lockCampaign(
    transaction: PlatformTransaction,
    campaignId: string,
  ): Promise<CampaignRow> {
    const response = await sql<CampaignRow>`select id, audience_id, template_id, name,
        channel, message_body, status, timezone,
        send_window_start::text as send_window_start,
        send_window_end::text as send_window_end, batch_size, rate_limit_per_minute,
        attribution_window_hours, cost_per_recipient_minor::text as cost_per_recipient_minor,
        currency_code, scheduled_at
      from campaigns.campaigns where id = ${campaignId}::uuid for update`.execute(transaction);
    const row = response.rows[0];
    if (!row) throw new CampaignsInvariantError('Campaign was not found');
    return row;
  }

  private async lockOpenRun(transaction: PlatformTransaction, campaignId: string) {
    const response = await sql<{
      id: string;
      status: string;
      scheduled_at: Date;
      started_at: Date | null;
    }>`select id, status, scheduled_at, started_at from campaigns.runs
       where campaign_id = ${campaignId}::uuid
         and status in ('SCHEDULED', 'RUNNING', 'PAUSED')
       order by sequence desc limit 1 for update`.execute(transaction);
    return response.rows[0];
  }

  private async maybeComplete(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    campaignId: string,
    runId: string,
  ): Promise<void> {
    const response = await sql<{ open_count: string }>`select count(*)::text as open_count
      from campaigns.recipients
      where run_id = ${runId}::uuid and status in ('PENDING', 'RESERVED', 'QUEUED')`.execute(
      transaction,
    );
    if (Number(response.rows[0]?.open_count ?? '0') !== 0) return;
    const run = await sql<{ id: string }>`update campaigns.runs
      set status = 'COMPLETED', finished_at = now(), updated_at = now()
      where id = ${runId}::uuid and status = 'RUNNING'
      returning id`.execute(transaction);
    if (!run.rows[0]) return;
    await sql`update campaigns.campaigns
      set status = 'COMPLETED', completed_at = now(), updated_at = now()
      where id = ${campaignId}::uuid and status = 'RUNNING'`.execute(transaction);
    await this.timeline(transaction, context, campaignId, runId, 'campaigns.completed', {});
  }

  private async recordUsage(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      meterKey: string;
      unit: string;
      quantity: number;
      campaignId: string;
      sourceId: string;
      idempotencyKey: string;
      channel: CampaignChannel;
    },
  ): Promise<void> {
    await sql`insert into platform.usage_records (
        tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
        source_type, source_id, resource_type, resource_id, correlation_id,
        causation_id, idempotency_key, bounded_metadata
      ) values (
        ${context.tenantId}::uuid, ${input.meterKey}, 1, ${input.quantity}, ${input.unit},
        now(), 'CAMPAIGN', ${input.sourceId}, 'campaigns.campaign', ${input.campaignId},
        ${context.correlationId}, ${context.requestId}, ${input.idempotencyKey},
        ${JSON.stringify({ channel: input.channel, outcome: 'queued' })}::jsonb
      ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
      transaction,
    );
  }

  private async recipientEvent(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    recipientId: string,
    eventType: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await sql`insert into campaigns.recipient_events (
        tenant_id, recipient_id, event_type, data
      ) values (
        ${context.tenantId}::uuid, ${recipientId}::uuid, ${eventType},
        ${JSON.stringify(data)}::jsonb
      )`.execute(transaction);
  }

  private async timeline(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    campaignId: string,
    runId: string | null,
    eventType: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await sql`insert into campaigns.timeline (
        tenant_id, campaign_id, run_id, event_type, actor_type, actor_id, data
      ) values (
        ${context.tenantId}::uuid, ${campaignId}::uuid, ${runId}::uuid, ${eventType},
        ${context.actorType}, ${context.actorId}::uuid, ${JSON.stringify(data)}::jsonb
      )`.execute(transaction);
  }

  private async assertActiveCustomer(
    transaction: PlatformTransaction,
    customerId: string,
  ): Promise<void> {
    const result = await sql<{ exists: boolean }>`select exists(
        select 1 from crm.customers where id = ${customerId}::uuid and status = 'ACTIVE'
      ) as exists`.execute(transaction);
    if (!result.rows[0]?.exists)
      throw new CampaignsInvariantError('Active CRM customer was not found');
  }
}
