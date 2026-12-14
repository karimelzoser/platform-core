'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import type { ApprovalActionState } from '../approval-action-state';
import type { Locale } from '../i18n/locale';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/*
 * Action errors return catalog strings in the request locale; raw API
 * detail is never echoed.
 */
async function errorState(key: MessageKey): Promise<OrderCommandState> {
  const locale = await getLocale();
  const message = translate(locale, key);
  return { status: 'error', error: message, message };
}

const refreshPath = revalidatePath as (path: string) => void;

export interface OrderActionState extends Omit<ApprovalActionState, 'status'> {
  status?: ApprovalActionState['status'];
  error?: string;
  completed?: boolean;
}

/** sendOrderCommand always reports a status, so it satisfies the approval form. */
type OrderCommandState = ApprovalActionState & { error?: string; completed?: boolean };

export async function requestOrderConfirmation(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  if (!orderId || !storeId) return errorState('orders.error.contextMissing');
  return sendOrderCommand(orderId, '/confirmation/request', { storeId });
}

export async function respondOrderConfirmation(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const response = required(formData, 'response');
  if (!orderId || !storeId || (response !== 'CONFIRMED' && response !== 'DECLINED'))
    return errorState('orders.error.confirmationResponse');
  return sendOrderCommand(orderId, '/confirmation/response', { storeId, response });
}

export async function evaluateOrderDuplicates(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  if (!orderId || !storeId) return errorState('orders.error.contextMissing');
  return sendOrderCommand(orderId, '/duplicates/evaluate', {
    storeId,
    lookbackDays: 5,
    threshold: 60,
  });
}

export async function reviewOrderDuplicate(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const candidateId = required(formData, 'candidateId');
  const decision = required(formData, 'decision');
  if (
    !orderId ||
    !storeId ||
    !candidateId ||
    (decision !== 'DISMISS' && decision !== 'CONFIRM_DUPLICATE')
  )
    return errorState('orders.error.duplicateDecision');
  return sendOrderCommand(orderId, `/duplicates/${candidateId}/review`, { storeId, decision });
}

export async function requestOrderModification(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  if (!orderId || !storeId) return errorState('orders.error.contextMissing');
  const customerEmail = optional(formData, 'customerEmail');
  const customerPhone = optional(formData, 'customerPhone');
  const note = optional(formData, 'note');
  const reason = optional(formData, 'reason');
  const patch: Record<string, string> = {};
  if (customerEmail) patch.customerEmail = customerEmail;
  if (customerPhone) patch.customerPhone = customerPhone;
  if (note) patch.note = note;
  if (!Object.keys(patch).length) return errorState('orders.error.modifyField');
  return sendOrderCommand(orderId, '/modifications', {
    storeId,
    patch,
    ...(reason ? { reason } : {}),
  });
}

export async function reviewOrderModification(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const requestId = required(formData, 'requestId');
  const decision = required(formData, 'decision');
  if (!orderId || !storeId || !requestId || (decision !== 'APPROVE' && decision !== 'REJECT'))
    return errorState('orders.error.modificationDecision');
  return sendOrderCommand(orderId, `/modifications/${requestId}/review`, { storeId, decision });
}

export async function requestOrderCancellation(
  _previous: OrderActionState,
  formData: FormData,
): Promise<OrderActionState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const reason = required(formData, 'reason');
  if (!orderId || !storeId || !reason) return errorState('orders.error.cancellationReason');
  return sendOrderCommand(orderId, '/cancellations', { storeId, reason });
}

export async function reviewOrderCancellation(
  _previous: ApprovalActionState,
  formData: FormData,
): Promise<OrderCommandState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const requestId = required(formData, 'requestId');
  const decision = required(formData, 'decision');
  const approvalId = optional(formData, 'approvalId');
  if (!orderId || !storeId || !requestId || (decision !== 'APPROVE' && decision !== 'REJECT'))
    return errorState('orders.error.cancellationDecision');
  return sendOrderCommand(
    orderId,
    `/cancellations/${requestId}/review`,
    { storeId, decision },
    approvalId,
  );
}

export async function queueOrderProviderAction(
  _previous: ApprovalActionState,
  formData: FormData,
): Promise<OrderCommandState> {
  const orderId = required(formData, 'orderId');
  const storeId = required(formData, 'storeId');
  const connectionId = required(formData, 'connectionId');
  const operation = required(formData, 'operation');
  const changeRequestId = optional(formData, 'changeRequestId');
  const approvalId = optional(formData, 'approvalId');
  if (
    !orderId ||
    !storeId ||
    !connectionId ||
    !operation ||
    !['CONFIRM', 'MODIFY', 'CANCEL'].includes(operation)
  )
    return errorState('orders.error.providerOperation');
  return sendOrderCommand(
    orderId,
    '/provider-actions',
    {
      storeId,
      connectionId,
      operation,
      ...(changeRequestId ? { changeRequestId } : {}),
    },
    approvalId,
  );
}

async function sendOrderCommand(
  orderId: string,
  suffix: string,
  body: Record<string, unknown>,
  approvalId?: string,
): Promise<OrderCommandState> {
  const locale: Locale = await getLocale();
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId) return errorState('common.message.signIn');
  if (!baseUrl) return errorState('orders.error.notConfigured');
  try {
    const response = await fetch(new URL(`/v1/commerce/orders/${orderId}${suffix}`, baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-tenant-id': tenantId,
        'idempotency-key': randomUUID(),
        ...(approvalId ? { 'x-approval-id': approvalId } : {}),
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403)
      return await errorState('orders.error.sessionNotAllowed');
    // HTTP 202: not done yet — a second person must approve first. The page
    // remembers the returned identifier and finishes in place.
    if (response.status === 202) {
      const body = (await response.json().catch(() => null)) as {
        approvalId?: unknown;
      } | null;
      if (typeof body?.approvalId === 'string') {
        return {
          status: 'waiting',
          approvalId: body.approvalId,
          message: translate(locale, 'approvalForm.waiting'),
        };
      }
      return await errorState('orders.error.needsApproval');
    }
    if (!response.ok) return await errorState('orders.error.operationFailed');
  } catch {
    return await errorState('orders.error.apiUnavailable');
  }
  refreshPath('/orders');
  refreshPath(`/orders/${orderId}`);
  return { status: 'done', completed: true, message: translate(locale, 'common.done') };
}

function required(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optional(formData: FormData, name: string): string | undefined {
  return required(formData, name);
}
