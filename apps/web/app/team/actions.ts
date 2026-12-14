'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { identityRequest } from '../identity-api';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/*
 * User-visible messages follow the request locale; raw API detail is
 * never echoed. The revoke redirect carries a code the page translates.
 */
async function localized(doneKey: MessageKey, errorKey: MessageKey) {
  const locale = await getLocale();
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return {
    done: translate(locale, doneKey),
    error: translate(locale, errorKey),
    messages,
  };
}

export async function inviteMember(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const { done, error, messages } = await localized(
    'team.done.invitationCreated',
    'team.error.emailRoleRequired',
  );
  const email = required(formData, 'email');
  const roleId = required(formData, 'roleId');
  if (!email || !roleId) return { status: 'error', message: error };
  const result = await identityRequest('/v1/identity/invitations', {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId'),
    body: { email, roleIds: [roleId], expiresInHours: 168 },
  });
  return approvalActionState(result, done, messages);
}

export async function revokeInvitation(formData: FormData): Promise<void> {
  const invitationId = required(formData, 'invitationId');
  if (!invitationId) redirectWith('invalid');
  const result = await identityRequest(`/v1/identity/invitations/${invitationId}/revoke`, {
    method: 'POST',
    idempotent: true,
  });
  redirectWith(
    result.kind === 'success'
      ? 'revoked'
      : result.kind === 'authentication_required'
        ? 'sign_in'
        : result.kind === 'configuration_error'
          ? 'not_configured'
          : result.kind === 'approval_required'
            ? 'waiting_approval'
            : 'failed',
  );
}

export async function setMemberStatus(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const { done, error, messages } = await localized(
    'team.done.memberStatusUpdated',
    'team.error.memberStatusRequired',
  );
  const membershipId = required(formData, 'membershipId');
  const status = required(formData, 'status');
  if (!membershipId || !status) return { status: 'error', message: error };
  const result = await identityRequest(`/v1/identity/members/${membershipId}/status`, {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId'),
    body: {
      status,
      ...(optional(formData, 'reason') ? { reason: optional(formData, 'reason') } : {}),
    },
  });
  return approvalActionState(result, done, messages);
}

export async function setMemberRoles(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const { done, error, messages } = await localized(
    'team.done.memberRolesUpdated',
    'team.error.selectRole',
  );
  const membershipId = required(formData, 'membershipId');
  const roleIds = formData
    .getAll('roleIds')
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim());
  if (!membershipId || roleIds.length === 0) return { status: 'error', message: error };
  const result = await identityRequest(`/v1/identity/members/${membershipId}/roles`, {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId'),
    body: { roleIds },
  });
  return approvalActionState(result, done, messages);
}

export async function saveRole(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const roleId = optional(formData, 'roleId');
  const { done, error, messages } = await localized(
    roleId ? 'team.done.roleUpdated' : 'team.done.roleCreated',
    'team.error.roleCodeNameRequired',
  );
  const code = required(formData, 'code');
  const name = required(formData, 'name');
  if (!code || !name) return { status: 'error', message: error };
  const permissionCodes = (optional(formData, 'permissionCodes') ?? '')
    .split(/[\s,]+/u)
    .map((value) => value.trim())
    .filter(Boolean);
  const result = await identityRequest(
    roleId ? `/v1/identity/roles/${roleId}` : '/v1/identity/roles',
    {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId'),
      body: {
        code,
        name,
        ...(optional(formData, 'description')
          ? { description: optional(formData, 'description') }
          : {}),
        permissionCodes,
      },
    },
  );
  return approvalActionState(result, done, messages);
}

export async function deleteRole(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const { done, error, messages } = await localized(
    'team.done.roleDeleted',
    'team.error.roleRequired',
  );
  const roleId = required(formData, 'roleId');
  if (!roleId) return { status: 'error', message: error };
  const result = await identityRequest(`/v1/identity/roles/${roleId}/delete`, {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId'),
  });
  return approvalActionState(result, done, messages);
}

function redirectWith(code: string): never {
  redirect(`/team?message=${code}`);
}

function required(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optional(formData: FormData, key: string): string | undefined {
  return required(formData, key);
}
