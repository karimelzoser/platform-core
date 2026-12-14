'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';
import { platformRequest } from '../campaigns/platform-api';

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

async function localized(doneKey: MessageKey) {
  const locale = await getLocale();
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return { done: translate(locale, doneKey), messages };
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function approvalId(formData: FormData): string | undefined {
  return required(formData, 'approvalId') || undefined;
}

/*
 * Plan changes, subscription status and invoice issue/void/mark-paid are
 * HIGH risk on the API: the first submit parks for a second person and
 * the form shows a plain waiting state (ApprovalActionForm); nothing
 * changes until approval, then the same button finishes it.
 */
export async function changePlan(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const result = await platformRequest('/v1/billing/plan/change', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { planKey: required(formData, 'planKey') },
  });
  const { done, messages } = await localized('billing.done.planChanged');
  return approvalActionState(result, done, messages);
}

export async function setSubscriptionStatus(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const status = required(formData, 'status');
  const result = await platformRequest('/v1/billing/subscription/status', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { status },
  });
  const doneKey: MessageKey =
    status === 'cancelled'
      ? 'billing.done.cancelled'
      : status === 'past_due'
        ? 'billing.done.pastDue'
        : 'billing.done.active';
  const { done, messages } = await localized(doneKey);
  return approvalActionState(result, done, messages);
}

export async function issueInvoice(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const invoiceId = required(formData, 'invoiceId');
  const result = await platformRequest(
    `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/issue`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('billing.done.issued');
  return approvalActionState(result, done, messages);
}

export async function voidInvoice(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const invoiceId = required(formData, 'invoiceId');
  const result = await platformRequest(
    `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/void`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('billing.done.voided');
  return approvalActionState(result, done, messages);
}

export async function markInvoicePaid(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const invoiceId = required(formData, 'invoiceId');
  const paymentReference = required(formData, 'paymentReference');
  const result = await platformRequest(
    `/v1/billing/invoices/${encodeURIComponent(invoiceId)}/mark-paid`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: approvalId(formData),
      body: paymentReference ? { paymentReference } : {},
    },
  );
  const { done, messages } = await localized('billing.done.paid');
  return approvalActionState(result, done, messages);
}

/** Draft generation is a normal write: one submit, plain result notice. */
export async function generateInvoice(formData: FormData): Promise<void> {
  void formData;
  const result = await platformRequest<{
    result: { id: string; invoiceNumber: string };
  }>('/v1/billing/invoices', { method: 'POST', idempotent: true, body: {} });
  if (result.kind === 'success') {
    redirect(
      `/billing?invoiceId=${encodeURIComponent(result.data.result.id)}&message=draft_created&invoiceNumber=${encodeURIComponent(result.data.result.invoiceNumber)}`,
    );
  }
  redirect(`/billing?message=${noticeCode(result, 'draft_created')}`);
}
