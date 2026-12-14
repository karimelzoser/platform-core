/*
 * Shared result shape for one-click actions that may need a second person's
 * approval. The backend answers HTTP 202 with its identifier; the
 * page remembers it (never shows it), shows a plain waiting state, and the
 * same button finishes the action once approved.
 */

import { translate } from './i18n/messages';

export interface ApprovalActionState {
  status: 'idle' | 'done' | 'waiting' | 'error';
  message?: string;
  approvalId?: string;
  /**
   * One-time secret (API key / webhook signing secret) returned by the
   * executed completion only. Shown once in the form, never persisted
   * in pending-approval storage, and gone on refresh by design.
   */
  secretOnce?: string;
}

/** English default for surfaces not yet migrated; migrated actions pass
 *  localised messages (see approvalActionState). */
export const WAITING_MESSAGE = translate('en', 'approvalForm.waiting');

export interface ApprovalActionMessages {
  waiting: string;
  signIn: string;
  notConfigured: string;
  failed: string;
}

const ENGLISH_MESSAGES: ApprovalActionMessages = {
  waiting: WAITING_MESSAGE,
  signIn: translate('en', 'approvalForm.error.signIn'),
  notConfigured: translate('en', 'approvalForm.error.notConfigured'),
  failed: translate('en', 'approvalForm.error.failed'),
};

/** Map a platform/identity API result to the shared action state. */
export function approvalActionState(
  result:
    | { kind: 'success' }
    | { kind: 'approval_required'; approvalId: string }
    | { kind: 'authentication_required' }
    | { kind: 'configuration_error' }
    | { kind: 'error'; detail: string },
  doneMessage: string,
  messages: ApprovalActionMessages = ENGLISH_MESSAGES,
): ApprovalActionState {
  if (result.kind === 'success') return { status: 'done', message: doneMessage };
  if (result.kind === 'approval_required') {
    return { status: 'waiting', approvalId: result.approvalId, message: messages.waiting };
  }
  if (result.kind === 'authentication_required') {
    return { status: 'error', message: messages.signIn };
  }
  if (result.kind === 'configuration_error') {
    return { status: 'error', message: messages.notConfigured };
  }
  // Raw provider detail is never echoed on migrated surfaces; unmigrated
  // callers keep the previous behaviour via the English defaults.
  return {
    status: 'error',
    message: messages === ENGLISH_MESSAGES ? result.detail : messages.failed,
  };
}
