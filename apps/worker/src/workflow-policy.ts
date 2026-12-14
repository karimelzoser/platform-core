/**
 * Shared Temporal policy for every workflow/activity family.
 *
 * This module is imported by workflow code, so it must stay deterministic
 * and dependency-free: no Node APIs, no I/O, no clocks except values passed
 * in by the caller. PostgreSQL remains canonical business state; Temporal
 * only coordinates. Domain mutation always goes through CommandExecutor in
 * activities, and provider calls happen after commit, never from workflows.
 */

/**
 * ApplicationFailure types that can never succeed on retry with the same
 * committed reference: malformed references, tenant/origin mismatches, and
 * authorization/approval outcomes that only a new human decision can change.
 * Activities classify errors into these types (see activity-support.ts);
 * everything else (database/NATS/OPA outages, idempotency-in-progress,
 * not-yet-due clock skew) stays retryable under the bounded retry policy.
 */
export const NON_RETRYABLE_ACTIVITY_ERROR_TYPES = [
  'InvalidWorkflowReference',
  'WorkflowTenantMismatch',
  'WorkflowOriginNotFound',
  'WorkflowResourceNotFound',
  'AuthorizationDenied',
  'ApprovalUnavailable',
  'ApprovalRequired',
] as const;

export type NonRetryableActivityErrorType = (typeof NON_RETRYABLE_ACTIVITY_ERROR_TYPES)[number];

export type ActivityProfile = 'snapshot' | 'command' | 'longRunning';

/**
 * The one place activity timeouts/retries are chosen.
 *
 * `snapshot` (read-only canonical state) and `command` (one CommandExecutor
 * mutation) keep the exact bounds both existing families already ran with
 * (30s start-to-close, 10m schedule-to-close, 12 attempts, 1s→30s backoff),
 * so standardising does not change in-flight behaviour. Both are short
 * database operations, so neither needs heartbeats: start-to-close already
 * bounds a hung attempt.
 *
 * `longRunning` is for future activities that legitimately run for minutes
 * (backfills, reconciliation scans). It requires the activity to heartbeat
 * via `withActivitySupport`, so a dead worker is detected in 20s instead of
 * at start-to-close. Do not use it for an activity that cannot heartbeat.
 */
export function standardActivityOptions(profile: ActivityProfile) {
  const retry = {
    initialInterval: '1 second',
    backoffCoefficient: 2,
    maximumInterval: '30 seconds',
    maximumAttempts: 12,
    nonRetryableErrorTypes: [...NON_RETRYABLE_ACTIVITY_ERROR_TYPES] as string[],
  } as const;
  switch (profile) {
    case 'snapshot':
    case 'command':
      return {
        startToCloseTimeout: '30 seconds',
        scheduleToCloseTimeout: '10 minutes',
        retry,
      } as const;
    case 'longRunning':
      return {
        startToCloseTimeout: '15 minutes',
        scheduleToCloseTimeout: '2 hours',
        heartbeatTimeout: '20 seconds',
        retry: { ...retry, maximumAttempts: 5 },
      } as const;
  }
}

/** Terminal canonical statuses per family; reaching one ends the workflow. */
export const RECOVERY_TERMINAL_STATUSES = ['RECOVERED', 'EXPIRED', 'CANCELLED'] as const;
export const CAMPAIGN_TERMINAL_STATUSES = ['COMPLETED', 'CANCELLED', 'FAILED', 'RUNNING'] as const;

export function isTerminalStatus(terminalStatuses: readonly string[], status: string): boolean {
  return terminalStatuses.includes(status);
}

export type DeadlineDecision =
  | { kind: 'wait'; waitMs: number }
  | { kind: 'due' }
  | { kind: 'invalid' };

/**
 * Pure deadline arithmetic for workflow timers. `invalid` means the
 * canonical timestamp did not parse — a data-integrity fault the workflow
 * must surface, never silently treat as due.
 */
export function deadlineDecision(deadlineIso: string, nowMs: number): DeadlineDecision {
  const deadlineMs = Date.parse(deadlineIso);
  if (!Number.isFinite(deadlineMs)) return { kind: 'invalid' };
  const waitMs = deadlineMs - nowMs;
  return waitMs > 0 ? { kind: 'wait', waitMs } : { kind: 'due' };
}

/**
 * Refresh signals are recorded in history even when they change nothing, so
 * signal spam grows history without bound. After this many refreshes the
 * workflow continues as new with the same committed reference and
 * re-snapshots canonical state; no business state lives in history.
 */
export const SIGNAL_HISTORY_GUARD_THRESHOLD = 100;

export function shouldContinueAsNew(revision: number): boolean {
  return revision >= SIGNAL_HISTORY_GUARD_THRESHOLD;
}

export interface ClassifiedActivityError {
  type: string;
  nonRetryable: boolean;
  message: string;
}

const NON_RETRYABLE_MESSAGE_TYPES: ReadonlyArray<{
  pattern: RegExp;
  type: NonRetryableActivityErrorType;
}> = [
  { pattern: /tenant mismatch/iu, type: 'WorkflowTenantMismatch' },
  { pattern: /workflow origin was not found/iu, type: 'WorkflowOriginNotFound' },
  { pattern: /\bwas not found\b/iu, type: 'WorkflowResourceNotFound' },
];

/**
 * Classify an activity failure for Temporal retry. Deterministic: the same
 * committed reference failing validation/authorization will fail identically
 * on every attempt, so retrying only delays visibility. Transient faults
 * (connection loss, OPA/NATS outage, idempotency still in progress, expiry
 * not yet due under clock skew) remain retryable.
 */
export function classifyActivityError(error: unknown): ClassifiedActivityError {
  const message = error instanceof Error ? error.message : 'Unknown activity error';
  const name = error instanceof Error ? error.name : '';
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  if (name === 'ZodError') {
    return { type: 'InvalidWorkflowReference', nonRetryable: true, message };
  }
  switch (code) {
    case 'authorization_denied':
      return { type: 'AuthorizationDenied', nonRetryable: true, message };
    case 'approval_unavailable':
      return { type: 'ApprovalUnavailable', nonRetryable: true, message };
    case 'approval_required':
      return { type: 'ApprovalRequired', nonRetryable: true, message };
    case 'idempotency_in_progress':
    case 'idempotency_conflict':
      // A concurrent executor may still commit; the bounded retry replays
      // the same deterministic idempotency key and converges.
      return { type: 'IdempotencyInProgress', nonRetryable: false, message };
    default:
      break;
  }
  for (const { pattern, type } of NON_RETRYABLE_MESSAGE_TYPES) {
    if (pattern.test(message)) return { type, nonRetryable: true, message };
  }
  return { type: name || 'ActivityError', nonRetryable: false, message };
}
