import { ApplicationFailure, Context } from '@temporalio/activity';
import { classifyActivityError } from './workflow-policy.js';

export interface ActivitySupportOptions {
  /** Heartbeat cadence; must stay well under the profile heartbeatTimeout. */
  heartbeatIntervalMs?: number;
  /** Injectable for tests; defaults to the Temporal activity context. */
  heartbeat?: () => void;
}

/**
 * Wrap an activity implementation with heartbeat + error classification.
 *
 * Heartbeats only fire inside a real Temporal activity context: the same
 * functions are also called directly by the orchestrators to verify a
 * committed reference before starting a workflow, where no context exists
 * and heartbeating must be a no-op rather than a failure.
 *
 * Failures are rethrown as ApplicationFailure carrying the classified type,
 * so the shared retry policy can stop retrying deterministic faults
 * (invalid reference, tenant mismatch, authorization) immediately while
 * transient faults keep their bounded retries.
 */
export function withActivitySupport<Args extends unknown[], Result>(
  implementation: (...args: Args) => Promise<Result>,
  options: ActivitySupportOptions = {},
): (...args: Args) => Promise<Result> {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
  const heartbeat = options.heartbeat ?? defaultHeartbeat;
  return async (...args: Args): Promise<Result> => {
    const timer = setInterval(() => {
      try {
        heartbeat();
      } catch {
        // No activity context (direct orchestrator call) or the attempt was
        // already cancelled; the activity result decides the outcome.
      }
    }, heartbeatIntervalMs);
    timer.unref();
    try {
      return await implementation(...args);
    } catch (error) {
      if (error instanceof ApplicationFailure) throw error;
      const classified = classifyActivityError(error);
      throw ApplicationFailure.create({
        message: classified.message,
        type: classified.type,
        nonRetryable: classified.nonRetryable,
        ...(error instanceof Error ? { cause: error } : {}),
      });
    } finally {
      clearInterval(timer);
    }
  };
}

function defaultHeartbeat(): void {
  Context.current().heartbeat();
}
