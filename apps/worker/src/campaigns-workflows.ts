import {
  CancelledFailure,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
} from '@temporalio/workflow';
import type { CampaignWorkflowReference } from '@platform/campaigns';
import type { CampaignActivities } from './campaigns-activities.js';
import {
  CAMPAIGN_TERMINAL_STATUSES,
  deadlineDecision,
  isTerminalStatus,
  shouldContinueAsNew,
  standardActivityOptions,
} from './workflow-policy.js';

export const refreshCampaign = defineSignal('refreshCampaign');
export const campaignCoordinationState = defineQuery<string>('campaignCoordinationState');

const activities = proxyActivities<CampaignActivities>(standardActivityOptions('command'));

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
  try {
    for (;;) {
      // Signal-spam history guard; patched() keeps pre-guard histories
      // replaying on their original code path.
      if (shouldContinueAsNew(revision) && patched('signal-history-guard-v1')) {
        await continueAsNew<typeof campaignScheduleWorkflow>(reference);
      }
      const observedRevision = revision;
      const snapshot = await activities.campaignSnapshot(reference);
      status = snapshot.runStatus;
      if (isTerminalStatus(CAMPAIGN_TERMINAL_STATUSES, status)) return status;
      const deadline = deadlineDecision(snapshot.scheduledAt, Date.now());
      if (deadline.kind === 'invalid') throw new Error('Invalid canonical campaign schedule');
      if (
        deadline.kind === 'wait' &&
        (await condition(() => revision !== observedRevision, deadline.waitMs))
      )
        continue;
      if (status === 'PAUSED') {
        // Paused before its send time: wait for a resume/cancel signal.
        // Cancellation still interrupts this wait immediately.
        await condition(() => revision !== observedRevision);
        continue;
      }
      const due = await activities.markCampaignRunDue(reference);
      status = due.status;
      return 'DUE';
    }
  } catch (error) {
    // Cancellation is an operator decision, not a failure: record it in the
    // queryable state and let Temporal mark the execution cancelled. The
    // canonical run is untouched; due-marking remains a command.
    if (isCancellation(error) || error instanceof CancelledFailure) status = 'CANCELLED';
    throw error;
  }
}
