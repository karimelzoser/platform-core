'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { identityRequest } from '../identity-api';
import { translate } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed. Approval errors return catalog strings
 * in the request locale.
 */
function noticeCode(result: { kind: string }, success: string): string {
  if (result.kind === 'success') return success;
  if (result.kind === 'authentication_required') return 'sign_in';
  if (result.kind === 'configuration_error') return 'not_configured';
  if (result.kind === 'approval_required') return 'waiting_approval';
  return 'failed';
}

export async function updateProfile(formData: FormData): Promise<void> {
  const locale = required(formData, 'locale');
  const timezone = required(formData, 'timezone');
  if (!locale || !timezone) redirectWith('locale_timezone_required');

  const result = await identityRequest('/v1/identity/profile', {
    method: 'POST',
    idempotent: true,
    body: {
      firstName: optional(formData, 'firstName'),
      lastName: optional(formData, 'lastName'),
      locale,
      timezone,
    },
  });
  redirectWith(noticeCode(result, 'profile_updated'));
}

export async function updateOrganization(formData: FormData): Promise<void> {
  const name = required(formData, 'name');
  const locale = required(formData, 'locale');
  const timezone = required(formData, 'timezone');
  if (!name || !locale || !timezone) redirectWith('organization_required');

  const result = await identityRequest('/v1/identity/organization', {
    method: 'POST',
    idempotent: true,
    body: {
      name,
      locale,
      timezone,
      ...(optional(formData, 'profileOwnerMembershipId')
        ? { profileOwnerMembershipId: optional(formData, 'profileOwnerMembershipId') }
        : {}),
    },
  });
  redirectWith(noticeCode(result, 'organization_updated'));
}

export async function updateMfaPolicy(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const locale = await getLocale();
  const mfaPolicy = required(formData, 'mfaPolicy');
  if (!mfaPolicy)
    return { status: 'error', message: translate(locale, 'settings.error.chooseMfa') };

  const result = await identityRequest('/v1/identity/organization/mfa-policy', {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId'),
    body: { mfaPolicy },
  });
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return approvalActionState(result, translate(locale, 'settings.done.mfaUpdated'), messages);
}

function redirectWith(code: string): never {
  redirect(`/settings?message=${code}`);
}

function required(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optional(formData: FormData, key: string): string | undefined {
  return required(formData, key);
}
