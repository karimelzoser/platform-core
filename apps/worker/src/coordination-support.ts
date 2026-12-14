import { logStructuredEvent } from './observability.js';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';

/**
 * Shared start/signal + poison-message handling for the NATS→Temporal
 * orchestrators (recovery, campaigns, and future families).
 *
 * Duplicate starts: workflow IDs are deterministic (stored on the canonical
 * row at creation) and every start uses REJECT_DUPLICATE, so a redelivered
 * committed event can never create a second execution or restart a terminal
 * history. Already-started is therefore success, not an error.
 *
 * Poison messages: durable consumers cap deliveries (max_deliver). Before
 * this, the final nak silently dropped the event and workflow coordination
 * was lost with only a generic log line. Now the last delivery emits a
 * structured dead-letter event carrying the identifiers needed to reconcile
 * (family, stream sequence, delivery count, error) and terminates the
 * message explicitly. The committed outbox row remains canonical evidence;
 * the tenant-scoped stuck-items API surfaces the resulting dead letters.
 */

export const COORDINATION_MAX_DELIVER = 8;
export const COORDINATION_NAK_DELAY_MS = 5_000;

export type CoordinationFailureAction = 'nak' | 'dead-letter';

export function coordinationFailureAction(
  deliveryCount: number,
  maxDeliver: number = COORDINATION_MAX_DELIVER,
): CoordinationFailureAction {
  return deliveryCount >= maxDeliver ? 'dead-letter' : 'nak';
}

export function isAlreadyStartedError(error: unknown): boolean {
  return (
    error instanceof WorkflowExecutionAlreadyStartedError ||
    (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError')
  );
}

export interface StartOrSignalOptions {
  client: Client;
  workflowType: string;
  taskQueue: string;
  workflowId: string;
  reference: unknown;
  /** 'start' for the creation event, 'signal' for later lifecycle events. */
  mode: 'start' | 'signal';
  signalName: string;
}

/**
 * Start the workflow, or signal-with-start so a lifecycle event that arrives
 * before the creation delivery still converges on one execution. Duplicate
 * delivery (already started / terminal history) resolves as success.
 */
export async function startOrSignalWorkflow(options: StartOrSignalOptions): Promise<void> {
  try {
    if (options.mode === 'start') {
      await options.client.workflow.start(options.workflowType, {
        taskQueue: options.taskQueue,
        workflowId: options.workflowId,
        args: [options.reference],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
    } else {
      await options.client.workflow.signalWithStart(options.workflowType, {
        taskQueue: options.taskQueue,
        workflowId: options.workflowId,
        args: [options.reference],
        signal: options.signalName,
        signalArgs: [],
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
    }
  } catch (error) {
    if (!isAlreadyStartedError(error)) throw error;
  }
}

export interface CoordinationMessage {
  info: { streamSequence: number; deliveryCount: number };
  ack(): void;
  nak(delayMs?: number): void;
  term(): void;
}

/**
 * Handle one failed coordination delivery: nak with delay while retries
 * remain; on the final delivery, log a structured dead-letter event and
 * terminate so the drop is explicit and reconcilable, never silent.
 */
export function handleCoordinationFailure(
  family: string,
  message: CoordinationMessage,
  error: unknown,
  log: (event: Record<string, unknown>) => void = logStructuredEvent,
): CoordinationFailureAction {
  const action = coordinationFailureAction(message.info.deliveryCount);
  const errorMessage = error instanceof Error ? error.message : 'Unknown coordination error';
  if (action === 'dead-letter') {
    log({
      level: 'error',
      event: 'coordination_dead_letter',
      family,
      streamSequence: message.info.streamSequence,
      deliveryCount: message.info.deliveryCount,
      error: errorMessage.slice(0, 500),
    });
    message.term();
  } else {
    log({
      level: 'error',
      event: `${family}_event_coordination_failed`,
      streamSequence: message.info.streamSequence,
      attempt: message.info.deliveryCount,
      error: errorMessage.slice(0, 500),
    });
    message.nak(COORDINATION_NAK_DELAY_MS);
  }
  return action;
}
