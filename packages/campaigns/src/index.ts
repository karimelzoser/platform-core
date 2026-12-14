import { createHash } from 'node:crypto';
import {
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { z } from 'zod';

export const campaignChannelSchema = z.enum(['EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM']);
export type CampaignChannel = z.infer<typeof campaignChannelSchema>;

export const campaignWorkflowReferenceSchema = z.object({
  tenantId: z.guid(),
  campaignId: z.guid(),
  runId: z.guid(),
  creationEventId: z.guid(),
  workflowId: z.string().min(1).max(500),
});
export type CampaignWorkflowReference = z.infer<typeof campaignWorkflowReferenceSchema>;

export interface CampaignRunSnapshot {
  campaignStatus: string;
  runStatus: string;
  scheduledAt: string;
  timezone: string;
  sendWindowStart: string;
  sendWindowEnd: string;
}

export function campaignWorkflowId(tenantId: string, runId: string): string {
  return `campaigns:${z.guid().parse(tenantId)}:${z.guid().parse(runId)}`;
}

export function campaignIsTerminal(status: string): boolean {
  return ['COMPLETED', 'CANCELLED', 'FAILED'].includes(status);
}

/**
 * Deterministic recipient identity for a frozen run. The same customer on
 * the same channel in the same run always maps to one recipient row, which
 * is what makes retries and replays unable to create a second send.
 */
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAMPAIGN_CHANNELS: ReadonlySet<string> = new Set([
  'EMAIL',
  'WHATSAPP',
  'MESSENGER',
  'INSTAGRAM',
]);

export function campaignRecipientKey(input: {
  tenantId: string;
  runId: string;
  customerId: string;
  channel: CampaignChannel;
}): string {
  // Queue item 21 measurement: this runs once per recipient when a
  // campaign freezes (10k+ times per schedule). Zod-parsing three GUIDs
  // plus the channel per call dominated the schedule CPU (~160ms per
  // 10k recipients in-process); a regex + set check keeps the same
  // reject-invalid-input behaviour at a fraction of the cost. The hash
  // input is byte-identical, so existing recipient keys do not change.
  for (const value of [input.tenantId, input.runId, input.customerId])
    if (!GUID_PATTERN.test(value))
      throw new Error(`Invalid GUID in campaign recipient key: ${value}`);
  if (!CAMPAIGN_CHANNELS.has(input.channel))
    throw new Error(`Invalid channel in campaign recipient key: ${input.channel}`);
  return createHash('sha256')
    .update([input.tenantId, input.runId, input.customerId, input.channel].join(':'))
    .digest('hex');
}

export function campaignAudienceSnapshotHash(recipientKeys: readonly string[]): string {
  return createHash('sha256')
    .update([...recipientKeys].sort().join('\n'))
    .digest('hex');
}

export type CampaignEligibility =
  | { eligible: true }
  | { eligible: false; status: 'SUPPRESSED' | 'SKIPPED'; code: string };

/**
 * Consent/suppression decision frozen into the recipient snapshot.
 * Only an explicit, unsuppressed OPTED_IN with a dispatchable canonical
 * Messaging conversation may receive a campaign message. UNKNOWN consent
 * is never treated as permission.
 */
export function evaluateCampaignEligibility(input: {
  customerStatus: string;
  consentStatus: string | null;
  consentSuppressedUntil: Date | null;
  campaignSuppressed: boolean;
  hasDispatchableConversation: boolean;
  now: Date;
}): CampaignEligibility {
  if (input.customerStatus !== 'ACTIVE')
    return { eligible: false, status: 'SKIPPED', code: 'CUSTOMER_NOT_ACTIVE' };
  if (input.campaignSuppressed)
    return { eligible: false, status: 'SUPPRESSED', code: 'CAMPAIGN_SUPPRESSION' };
  if (input.consentStatus === 'OPTED_OUT')
    return { eligible: false, status: 'SUPPRESSED', code: 'OPTED_OUT' };
  if (input.consentStatus !== 'OPTED_IN')
    return { eligible: false, status: 'SUPPRESSED', code: 'CONSENT_UNKNOWN' };
  if (input.consentSuppressedUntil && input.consentSuppressedUntil > input.now)
    return { eligible: false, status: 'SUPPRESSED', code: 'TEMPORARILY_SUPPRESSED' };
  if (!input.hasDispatchableConversation)
    return { eligible: false, status: 'SKIPPED', code: 'NO_DISPATCHABLE_CONVERSATION' };
  return { eligible: true };
}

function minutesOfDay(value: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/u.exec(value);
  if (!match) throw new Error(`Invalid send-window time: ${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Send-window check in the campaign timezone. Windows are same-day
 * (end after start, enforced by schema) and evaluated with the IANA
 * timezone database through Intl, so DST transitions are handled.
 */
export function isWithinSendWindow(input: {
  now: Date;
  timezone: string;
  sendWindowStart: string;
  sendWindowEnd: string;
}): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: input.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(input.now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
  const current = hour * 60 + minute;
  return (
    current >= minutesOfDay(input.sendWindowStart) && current < minutesOfDay(input.sendWindowEnd)
  );
}

export function assertValidTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone });
  } catch {
    throw new Error(`Unknown IANA timezone: ${timezone}`);
  }
}

/**
 * Shared lifecycle commands used by the API and by Temporal coordination.
 * The worker-facing due check is deliberately LOW risk: the HIGH-risk,
 * approval-gated decision is the human launch, never the timer.
 */
export class CampaignLifecycleCommands {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
  ) {}

  public async snapshot(
    context: TenantRequestContext,
    input: CampaignWorkflowReference,
  ): Promise<CampaignRunSnapshot> {
    const reference = campaignWorkflowReferenceSchema.parse(input);
    if (context.tenantId !== reference.tenantId)
      throw new Error('Campaign workflow tenant mismatch');
    return withTenantTransaction(this.database, context, async (transaction) => {
      // A queue message is not permission to invent business state: require
      // the committed schedule event and its canonical run/campaign rows.
      const response = await sql<{
        campaign_status: string;
        run_status: string;
        scheduled_at: Date;
        timezone: string;
        send_window_start: string;
        send_window_end: string;
      }>`select campaign.status as campaign_status, run.status as run_status,
           run.scheduled_at, campaign.timezone,
           campaign.send_window_start::text as send_window_start,
           campaign.send_window_end::text as send_window_end
         from campaigns.runs run
         join campaigns.campaigns campaign
           on campaign.tenant_id = run.tenant_id and campaign.id = run.campaign_id
         join platform.outbox_events event on event.tenant_id = run.tenant_id
           and event.id = ${reference.creationEventId}::uuid
           and event.event_type = 'campaigns.campaign.scheduled'
           and event.event_version = 1
           and event.data->>'runId' = run.id::text
           and event.data->>'workflowId' = run.temporal_workflow_id
         where run.id = ${reference.runId}::uuid
           and run.campaign_id = ${reference.campaignId}::uuid
           and run.temporal_workflow_id = ${reference.workflowId}`.execute(transaction);
      const row = response.rows[0];
      if (!row) throw new Error('Committed campaign workflow origin was not found');
      return {
        campaignStatus: row.campaign_status,
        runStatus: row.run_status,
        scheduledAt: row.scheduled_at.toISOString(),
        timezone: row.timezone,
        sendWindowStart: row.send_window_start,
        sendWindowEnd: row.send_window_end,
      };
    });
  }

  /**
   * Records that a scheduled run reached its send time. This never sends:
   * launch remains the approval-gated human command. Premature checks
   * throw so Temporal retries instead of caching a no-op.
   */
  public async markRunDue(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: CampaignWorkflowReference,
  ): Promise<CommandResult<{ campaignId: string; runId: string; status: string }>> {
    const reference = campaignWorkflowReferenceSchema.parse(input);
    if (context.tenantId !== reference.tenantId)
      throw new Error('Campaign workflow tenant mismatch');
    return this.commands.execute(
      {
        action: 'campaigns.run.due',
        permission: 'campaigns.read',
        risk: 'LOW',
        resource: () => ({ type: 'campaigns.run', id: reference.runId }),
        event: {
          type: 'campaigns.run.due',
          data: (_input, result) => result,
          dedupeKey: () => `campaigns:due:${reference.runId}`,
        },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const response = await sql<{
            campaign_status: string;
            run_status: string;
            scheduled_at: Date;
          }>`select campaign.status as campaign_status, run.status as run_status,
               run.scheduled_at
             from campaigns.runs run
             join campaigns.campaigns campaign
               on campaign.tenant_id = run.tenant_id and campaign.id = run.campaign_id
             where run.id = ${reference.runId}::uuid
               and run.campaign_id = ${reference.campaignId}::uuid
             for update of run`.execute(transaction);
          const row = response.rows[0];
          if (!row) throw new Error('Campaign run was not found');
          if (campaignIsTerminal(row.run_status) || row.campaign_status === 'CANCELLED') {
            return {
              campaignId: reference.campaignId,
              runId: reference.runId,
              status: row.run_status,
            };
          }
          if (row.scheduled_at > new Date()) throw new Error('Campaign run is not due yet');
          await sql`insert into campaigns.timeline (
              tenant_id, campaign_id, run_id, event_type, actor_type, actor_id, data
            ) values (
              ${context.tenantId}::uuid, ${reference.campaignId}::uuid,
              ${reference.runId}::uuid, 'campaigns.run_due', 'SERVICE', null,
              ${JSON.stringify({ scheduledAt: row.scheduled_at.toISOString() })}::jsonb
            )`.execute(transaction);
          return {
            campaignId: reference.campaignId,
            runId: reference.runId,
            status: row.run_status,
          };
        },
      },
      { context, input: { ...reference }, idempotencyKey },
    );
  }
}
