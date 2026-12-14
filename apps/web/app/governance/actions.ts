'use server';

import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { platformRequest } from '../campaigns/platform-api';
import { formatDate } from '../i18n/locale';
import { translate, translatePlural, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/* User-visible messages follow the request locale; raw API detail is never echoed. */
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
 * Turning retention on (or shortening it), creating a customer export
 * and erasing a customer are HIGH risk on the API: the first submit
 * parks for a second person and the form shows a plain waiting state.
 * Turning retention off, dry-run counts and consent opt-out are not.
 */

export async function setRetention(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const intent = required(formData, 'intent');
  const days = Number(required(formData, 'retainDays'));
  const result = await platformRequest('/v1/governance/retention', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: {
      dataClass: required(formData, 'dataClass'),
      enabled: intent !== 'disable',
      retainDays: intent === 'disable' ? null : Number.isInteger(days) ? days : null,
    },
  });
  const { done, messages } = await localized(
    intent === 'disable' ? 'governance.done.retentionOff' : 'governance.done.retentionOn',
  );
  return approvalActionState(result, done, messages);
}

export async function dryRunRetention(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const result = await platformRequest<{ wouldDelete: number; cutoffAt: string }>(
    '/v1/governance/retention/dry-run',
    {
      method: 'POST',
      body: {
        dataClass: required(formData, 'dataClass'),
        retainDays: Number(required(formData, 'retainDays')),
      },
    },
  );
  const { messages, locale } = await localized('governance.done.dryRun.other');
  if (result.kind === 'success')
    return {
      status: 'done',
      message: translatePlural(locale, 'governance.done.dryRun', result.data.wouldDelete, {
        date: formatDate(locale, result.data.cutoffAt),
      }),
    };
  return approvalActionState(result, '', messages);
}

export async function createCustomerExport(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const result = await platformRequest('/v1/governance/exports', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { customerId: required(formData, 'customerId') },
  });
  const { done, messages } = await localized('governance.done.exportCreated');
  return approvalActionState(result, done, messages);
}

export async function eraseCustomer(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  if (required(formData, 'confirm') !== 'yes') {
    const locale = await getLocale();
    return { status: 'error', message: translate(locale, 'governance.error.confirmErase') };
  }
  const result = await platformRequest('/v1/governance/erasures', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { customerId: required(formData, 'customerId') },
  });
  const { done, messages } = await localized('governance.done.erased');
  return approvalActionState(result, done, messages);
}

export async function updateConsent(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const customerId = required(formData, 'customerId');
  const result = await platformRequest(
    `/v1/governance/customers/${encodeURIComponent(customerId)}/consent`,
    {
      method: 'POST',
      idempotent: true,
      body: {
        channel: required(formData, 'channel'),
        status: required(formData, 'status'),
        source: required(formData, 'source'),
        reason: required(formData, 'reason') || null,
      },
    },
  );
  const { done, messages } = await localized('governance.done.consentUpdated');
  return approvalActionState(result, done, messages);
}
