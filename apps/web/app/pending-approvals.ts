/*
 * Pending approvals the current person asked for, kept in this browser keyed
 * by action + resource. This replaces copying an identifier between pages:
 * the surface that started the action remembers it, shows "waiting", and
 * finishes the same action in one click once a second person approves.
 * The ID is never shown to the person.
 */

export interface PendingApproval {
  approvalId: string;
  action: string;
  resourceId: string;
  requestedAt: string;
  /*
   * What the person submitted, so finishing after approval (even after a
   * reload) replays the exact approved request instead of form defaults.
   * Cleared with the entry when the action finishes or is rejected/expired.
   */
  fields?: Record<string, string[]>;
  /** The button that started it (e.g. decision=APPROVE), when it has a value. */
  submitter?: { name: string; value: string };
}

const STORAGE_KEY = 'platform.pending-approvals.v1';

export function pendingKey(action: string, resourceId: string): string {
  return `${action}:${resourceId}`;
}

export function parsePending(raw: string | null): Record<string, PendingApproval> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const entries: Record<string, PendingApproval> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        value &&
        typeof value === 'object' &&
        typeof (value as PendingApproval).approvalId === 'string' &&
        typeof (value as PendingApproval).action === 'string' &&
        typeof (value as PendingApproval).resourceId === 'string'
      ) {
        const pending = value as PendingApproval;
        entries[key] = {
          approvalId: pending.approvalId,
          action: pending.action,
          resourceId: pending.resourceId,
          requestedAt: typeof pending.requestedAt === 'string' ? pending.requestedAt : '',
          ...(isFields(pending.fields) ? { fields: pending.fields } : {}),
          ...(isSubmitter(pending.submitter) ? { submitter: pending.submitter } : {}),
        };
      }
    }
    return entries;
  } catch {
    return {};
  }
}

function isFields(value: unknown): value is Record<string, string[]> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    Object.values(value as Record<string, unknown>).every(
      (entry) => Array.isArray(entry) && entry.every((item) => typeof item === 'string'),
    )
  );
}

function isSubmitter(value: unknown): value is { name: string; value: string } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { value?: unknown }).value === 'string'
  );
}

function readAll(): Record<string, PendingApproval> {
  try {
    return parsePending(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return {};
  }
}

function writeAll(entries: Record<string, PendingApproval>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Storage can be unavailable (private mode); the flow still works for
    // this page view through component state.
  }
}

export function rememberPendingApproval(pending: PendingApproval): void {
  const entries = readAll();
  entries[pendingKey(pending.action, pending.resourceId)] = pending;
  writeAll(entries);
}

export function readPendingApproval(action: string, resourceId: string): PendingApproval | null {
  return readAll()[pendingKey(action, resourceId)] ?? null;
}

export function forgetPendingApproval(action: string, resourceId: string): void {
  const key = pendingKey(action, resourceId);
  const entries = Object.fromEntries(
    Object.entries(readAll()).filter(([entryKey]) => entryKey !== key),
  );
  writeAll(entries);
}
