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
import type { RecoveryWorkflowReference } from '@platform/recovery';
import type { RecoveryActivities } from './recovery-activities.js';
import {
  RECOVERY_TERMINAL_STATUSES,
  deadlineDecision,
  isTerminalStatus,
  shouldContinueAsNew,
  standardActivityOptions,
} from './workflow-policy.js';

export const refreshRecovery = defineSignal('refreshRecovery');
export const recoveryCoordinationState = defineQuery<string>('recoveryCoordinationState');

const activities = proxyActivities<RecoveryActivities>(standardActivityOptions('command'));

/** Only IDs and a committed-event reference enter history; PostgreSQL owns state. */
export async function recoveryExpiryWorkflow(
  reference: RecoveryWorkflowReference,
): Promise<string> {
  let revision = 0;
  let status = 'STARTING';
  setHandler(refreshRecovery, () => {
    revision += 1;
  });
  setHandler(recoveryCoordinationState, () => status);
  try {
    for (;;) {
      // Signal-spam history guard; patched() keeps pre-guard histories
      // replaying on their original code path.
      if (shouldContinueAsNew(revision) && patched('signal-history-guard-v1')) {
        await continueAsNew<typeof recoveryExpiryWorkflow>(reference);
      }
      const observedRevision = revision;
      const snapshot = await activities.recoverySnapshot(reference);
      status = snapshot.status;
      if (isTerminalStatus(RECOVERY_TERMINAL_STATUSES, status)) return status;
      const deadline = deadlineDecision(snapshot.expiresAt, Date.now());
      if (deadline.kind === 'invalid') throw new Error('Invalid canonical recovery expiry');
      if (
        deadline.kind === 'wait' &&
        (await condition(() => revision !== observedRevision, deadline.waitMs))
      )
        continue;
      // Expiry is rechecked under row lock and OPA by the same command as the API.
      // No provider action or contact body is ever executed from this workflow.
      const expired = await activities.expireRecovery(reference);
      status = expired.status;
      return status;
    }
  } catch (error) {
    // Cancellation is an operator decision, not a failure: record it in the
    // queryable state and let Temporal mark the execution cancelled. The
    // canonical opportunity is untouched; expiry remains a command.
    if (isCancellation(error) || error instanceof CancelledFailure) status = 'CANCELLED';
    throw error;
  }
}
