import { type CommandExecutor, type TenantRequestContext } from '@platform/command-execution';
import { type PlatformDatabase } from '@platform/database';
import {
  CampaignLifecycleCommands,
  campaignWorkflowReferenceSchema,
  type CampaignRunSnapshot,
  type CampaignWorkflowReference,
} from '@platform/campaigns';
import { withActivitySupport } from './activity-support.js';

export interface CampaignActivities {
  campaignSnapshot(reference: CampaignWorkflowReference): Promise<CampaignRunSnapshot>;
  markCampaignRunDue(reference: CampaignWorkflowReference): Promise<{ status: string }>;
}

export function createCampaignActivities(
  database: PlatformDatabase,
  commands: CommandExecutor,
): CampaignActivities {
  const lifecycle = new CampaignLifecycleCommands(database, commands);
  const context = (reference: CampaignWorkflowReference): TenantRequestContext => ({
    tenantId: reference.tenantId,
    actorId: null,
    subject: 'worker:campaign-lifecycle',
    requestId: reference.creationEventId,
    correlationId: reference.workflowId,
    actorType: 'SERVICE',
    permissions: ['campaigns.read'],
  });
  return {
    campaignSnapshot: withActivitySupport(async (input) => {
      const reference = campaignWorkflowReferenceSchema.parse(input);
      return lifecycle.snapshot(context(reference), reference);
    }),
    markCampaignRunDue: withActivitySupport(async (input) => {
      const reference = campaignWorkflowReferenceSchema.parse(input);
      const requestContext = context(reference);
      const snapshot = await lifecycle.snapshot(requestContext, reference);
      const due = await lifecycle.markRunDue(
        requestContext,
        `${reference.workflowId}:due:${snapshot.scheduledAt}`,
        reference,
      );
      return { status: due.result.status };
    }),
  };
}
