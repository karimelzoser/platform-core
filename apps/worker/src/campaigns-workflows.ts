import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import type { CampaignWorkflowReference } from '@platform/campaigns';
import type { CampaignActivities } from './campaigns-activities.js';

export const refreshCampaign = defineSignal('refreshCampaign');
export const campaignCoordinationState = defineQuery<string>('campaignCoordinationState');

const activities = proxyActivities<CampaignActivities>({
  startToCloseTimeout: '30 seconds',
  scheduleToCloseTimeout: '10 minutes',
  retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 12 },
});

/**
 * Only IDs and a committed-event reference enter history; PostgreSQL owns
 * state. The workflow records that a run is due — it never launches or
 * sends, because launch is the approval-gated human command.
 */
export async function campaignScheduleWorkflow(
  reference: CampaignWorkflowReference,
): Promise<string> {
  let revision = 0;
  let status = 'STARTING';
  setHandler(refreshCampaign, () => {
    revision += 1;
  });
  setHandler(campaignCoordinationState, () => status);
  for (;;) {
    const observedRevision = revision;
    const snapshot = await activities.campaignSnapshot(reference);
    status = snapshot.runStatus;
    if (['COMPLETED', 'CANCELLED', 'FAILED', 'RUNNING'].includes(status)) return status;
    const wait = Date.parse(snapshot.scheduledAt) - Date.now();
    if (!Number.isFinite(wait)) throw new Error('Invalid canonical campaign schedule');
    if (wait > 0 && (await condition(() => revision !== observedRevision, wait))) continue;
    if (status === 'PAUSED') {
      // Paused before its send time: wait for a resume/cancel signal.
      await condition(() => revision !== observedRevision);
      continue;
    }
    const due = await activities.markCampaignRunDue(reference);
    status = due.status;
    return 'DUE';
  }
}
