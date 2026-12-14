'use server';

import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { platformRequest } from '../campaigns/platform-api';
import { getLocale } from '../i18n/server';
import { translate, type MessageKey } from '../i18n/messages';

// User-visible messages follow the request locale; raw API detail is not echoed.
async function localized(doneKey: MessageKey) {
  const locale = await getLocale();
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return { done: translate(locale, doneKey), messages, locale };
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function approvalId(formData: FormData): string | undefined {
  return required(formData, 'approvalId') || undefined;
}

/*
 * Admin controls delegate to the canonical commands on the API. HIGH
 * actions (role change, remove member, resend invitation, disconnect
 * connection, pause all automations, kill switch off) park for a
 * second person: the form shows a plain waiting state and the same
 * button finishes the action once approved. No approval ID is ever
 * shown or pasted.
 */

export async function setMemberRole(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const membershipId = required(formData, 'membershipId');
  const roleId = required(formData, 'roleId');
  if (!membershipId || !roleId) {
    const { locale } = await localized('admin.error.pickRole');
    return { status: 'error', message: translate(locale, 'admin.error.pickRole') };
  }
  const result = await platformRequest(
    `/v1/admin/members/${encodeURIComponent(membershipId)}/roles`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: approvalId(formData),
      body: { roleIds: [roleId] },
    },
  );
  const { done, messages } = await localized('admin.done.roleUpdated');
  return approvalActionState(result, done, messages);
}

export async function removeMember(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const membershipId = required(formData, 'membershipId');
  const result = await platformRequest(
    `/v1/admin/members/${encodeURIComponent(membershipId)}/remove`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData), body: {} },
  );
  const { done, messages } = await localized('admin.done.memberRemoved');
  return approvalActionState(result, done, messages);
}

export async function resendInvitation(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const invitationId = required(formData, 'invitationId');
  const result = await platformRequest(
    `/v1/admin/invitations/${encodeURIComponent(invitationId)}/resend`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData), body: {} },
  );
  const { done, messages } = await localized('admin.done.invitationResent');
  return approvalActionState(result, done, messages);
}

export async function revokeInvitation(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const invitationId = required(formData, 'invitationId');
  const result = await platformRequest(
    `/v1/admin/invitations/${encodeURIComponent(invitationId)}/revoke`,
    { method: 'POST', idempotent: true },
  );
  const { done, messages } = await localized('admin.done.invitationRevoked');
  return approvalActionState(result, done, messages);
}

export async function setKillSwitch(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const on = required(formData, 'on') === 'true';
  const result = await platformRequest('/v1/admin/ai/kill-switch', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { on },
  });
  const { done, messages } = await localized(on ? 'admin.done.aiStopped' : 'admin.done.aiAllowed');
  return approvalActionState(result, done, messages);
}

export async function disableConnection(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const connectionId = required(formData, 'connectionId');
  const result = await platformRequest(
    `/v1/admin/connections/${encodeURIComponent(connectionId)}/disable`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('admin.done.disconnected');
  return approvalActionState(result, done, messages);
}

export async function pauseAllAutomations(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const result = await platformRequest('/v1/admin/automations/pause-all', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
  });
  const { done, messages } = await localized('admin.done.pausedAll');
  return approvalActionState(result, done, messages);
}
