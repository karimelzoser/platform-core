'use server';

import type { Route } from 'next';
import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { getLocale } from '../i18n/server';
import { translate, type MessageKey } from '../i18n/messages';
import { platformRequest } from './platform-api';

/*
 * User-visible messages follow the request locale. Redirect notices carry
 * codes the page translates; raw API detail is never echoed.
 */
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

class InvalidInput extends Error {}

async function approvalGuard(
  run: () => Promise<ApprovalActionState>,
): Promise<ApprovalActionState> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof InvalidInput) {
      const locale = await getLocale();
      return { status: 'error', message: translate(locale, 'common.message.invalid') };
    }
    throw error;
  }
}

function noticeCode(
  result: Awaited<ReturnType<typeof platformRequest>>,
  successCode: string,
): string {
  return result.kind === 'success'
    ? successCode
    : result.kind === 'approval_required'
      ? 'waiting_approval'
      : result.kind === 'authentication_required'
        ? 'sign_in'
        : result.kind === 'configuration_error'
          ? 'not_configured'
          : 'failed';
}

async function redirectGuard(invalidPath: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof InvalidInput) redirect(`${invalidPath}?message=invalid` as Route);
    throw error;
  }
}

export async function saveReturnPolicy(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard(async () => {
    const body = {
      storeId: required(formData, 'storeId'),
      name: required(formData, 'name'),
      returnWindowDays: integer(formData, 'returnWindowDays'),
      requireInspection: checkbox(formData, 'requireInspection'),
      allowExchange: checkbox(formData, 'allowExchange'),
      allowStoreCredit: checkbox(formData, 'allowStoreCredit'),
    };
    const result = await platformRequest('/v1/returns/policies', {
      method: 'POST',
      body,
      idempotent: true,
      approvalId: optional(formData, 'approvalId'),
    });
    const { done, messages } = await localized('returns.done.policySaved');
    return approvalActionState(result, done, messages);
  });
}

export async function createReturnRequest(formData: FormData): Promise<void> {
  return redirectGuard('/returns/new', async () => {
    const kind = required(formData, 'kind');
    const orderLineId = required(formData, 'orderLineId');
    const exchangeVariantId = optional(formData, 'exchangeVariantId');
    const result = await platformRequest<{ result?: { requestId?: string }; requestId?: string }>(
      '/v1/returns/requests',
      {
        method: 'POST',
        idempotent: true,
        body: {
          storeId: required(formData, 'storeId'),
          orderId: required(formData, 'orderId'),
          kind,
          reasonCode: required(formData, 'reasonCode').toUpperCase(),
          customerNote: optional(formData, 'customerNote'),
          lines: [
            {
              orderLineId,
              quantity: integer(formData, 'quantity'),
              ...(kind === 'EXCHANGE' && exchangeVariantId ? { exchangeVariantId } : {}),
            },
          ],
        },
      },
    );
    if (result.kind !== 'success')
      redirect(`/returns/new?message=${noticeCode(result, 'created')}` as Route);
    const requestId = result.data.result?.requestId ?? result.data.requestId;
    redirect(
      (requestId
        ? `/returns/${encodeURIComponent(requestId)}?message=created`
        : '/returns?message=created') as Route,
    );
  });
}

export async function reviewReturnRequest(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard(async () => {
    const requestId = required(formData, 'requestId');
    const result = await platformRequest(
      `/v1/returns/requests/${encodeURIComponent(requestId)}/review`,
      {
        method: 'POST',
        idempotent: true,
        approvalId: optional(formData, 'approvalId'),
        body: {
          decision: required(formData, 'decision'),
          internalNote: optional(formData, 'internalNote'),
        },
      },
    );
    const { done, messages } = await localized('returns.done.reviewRecorded');
    return approvalActionState(result, done, messages);
  });
}

export async function inspectReturnLine(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard(async () => {
    const requestId = required(formData, 'requestId');
    const result = await platformRequest(
      `/v1/returns/requests/${encodeURIComponent(requestId)}/inspection`,
      {
        method: 'POST',
        idempotent: true,
        approvalId: optional(formData, 'approvalId'),
        body: {
          lines: [
            {
              lineId: required(formData, 'lineId'),
              receivedQuantity: integer(formData, 'receivedQuantity'),
              acceptedQuantity: integer(formData, 'acceptedQuantity'),
              inspectionStatus: required(formData, 'inspectionStatus'),
              conditionCode: optional(formData, 'conditionCode')?.toUpperCase(),
              restockDisposition: required(formData, 'restockDisposition'),
            },
          ],
        },
      },
    );
    const { done, messages } = await localized('returns.done.inspectionRecorded');
    return approvalActionState(result, done, messages);
  });
}

export async function issueRefund(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard(async () => {
    const requestId = required(formData, 'requestId');
    const result = await platformRequest(
      `/v1/returns/requests/${encodeURIComponent(requestId)}/refunds`,
      {
        method: 'POST',
        idempotent: true,
        approvalId: optional(formData, 'approvalId'),
        body: {
          sourcePaymentId: required(formData, 'sourcePaymentId'),
          connectionId: required(formData, 'connectionId'),
          amountMinor: integer(formData, 'amountMinor'),
          currency: required(formData, 'currency').toUpperCase(),
          reason: required(formData, 'reason'),
        },
      },
    );
    const { done, messages } = await localized('returns.done.refundQueued');
    return approvalActionState(result, done, messages);
  });
}

export async function reconcileRefund(formData: FormData): Promise<void> {
  const requestId = optional(formData, 'requestId');
  return redirectGuard(
    requestId ? `/returns/${encodeURIComponent(requestId)}` : '/returns',
    async () => {
      const id = required(formData, 'requestId');
      const refundId = required(formData, 'refundId');
      const result = await platformRequest(
        `/v1/returns/refunds/${encodeURIComponent(refundId)}/reconcile`,
        { method: 'POST', idempotent: true },
      );
      redirect(back(id, noticeCode(result, 'refund_reconciled')));
    },
  );
}

export async function createExchange(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard(async () => {
    const requestId = required(formData, 'requestId');
    const result = await platformRequest(
      `/v1/returns/requests/${encodeURIComponent(requestId)}/exchanges`,
      {
        method: 'POST',
        idempotent: true,
        approvalId: optional(formData, 'approvalId'),
        body: {
          priceAdjustmentMinor: signedInteger(formData, 'priceAdjustmentMinor'),
          currency: required(formData, 'currency').toUpperCase(),
        },
      },
    );
    const { done, messages } = await localized('returns.done.exchangeApproved');
    return approvalActionState(result, done, messages);
  });
}

export async function fulfillExchange(formData: FormData): Promise<void> {
  const requestId = optional(formData, 'requestId');
  return redirectGuard(
    requestId ? `/returns/${encodeURIComponent(requestId)}` : '/returns',
    async () => {
      const id = required(formData, 'requestId');
      const exchangeId = required(formData, 'exchangeId');
      const result = await platformRequest(
        `/v1/returns/exchanges/${encodeURIComponent(exchangeId)}/fulfill`,
        {
          method: 'POST',
          idempotent: true,
          body: { replacementOrderId: required(formData, 'replacementOrderId') },
        },
      );
      redirect(back(id, noticeCode(result, 'exchange_linked')));
    },
  );
}

export async function resolveReturnRequest(formData: FormData): Promise<void> {
  const requestId = optional(formData, 'requestId');
  return redirectGuard(
    requestId ? `/returns/${encodeURIComponent(requestId)}` : '/returns',
    async () => {
      const id = required(formData, 'requestId');
      const result = await platformRequest(
        `/v1/returns/requests/${encodeURIComponent(id)}/resolve`,
        { method: 'POST', idempotent: true },
      );
      redirect(back(id, noticeCode(result, 'resolved')));
    },
  );
}

function back(requestId: string, code: string): Route {
  return `/returns/${encodeURIComponent(requestId)}?message=${code}` as Route;
}

function required(formData: FormData, key: string): string {
  const value = optional(formData, key);
  if (!value) throw new InvalidInput(key);
  return value;
}

function optional(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integer(formData: FormData, key: string): number {
  const value = Number(required(formData, key));
  if (!Number.isInteger(value) || value < 0) throw new InvalidInput(key);
  return value;
}

function signedInteger(formData: FormData, key: string): number {
  const value = Number(required(formData, key));
  if (!Number.isInteger(value)) throw new InvalidInput(key);
  return value;
}

function checkbox(formData: FormData, key: string): boolean {
  return formData.get(key) === 'on';
}
