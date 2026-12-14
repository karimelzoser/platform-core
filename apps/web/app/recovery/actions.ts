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
  doneKey: MessageKey,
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

export async function saveRecoveryPolicy(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard('recovery.done.policySaved', async () => {
    const channels = formData
      .getAll('channels')
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const result = await platformRequest('/v1/recovery/policies', {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId'),
      body: {
        storeId: required(formData, 'storeId'),
        name: required(formData, 'name'),
        abandonmentDelayMinutes: integer(formData, 'abandonmentDelayMinutes'),
        opportunityTtlHours: integer(formData, 'opportunityTtlHours'),
        maxAttempts: integer(formData, 'maxAttempts'),
        cooldownMinutes: integer(formData, 'cooldownMinutes'),
        attributionWindowHours: integer(formData, 'attributionWindowHours'),
        channels,
        maxOfferPercentBasisPoints: integer(formData, 'maxOfferPercentBasisPoints'),
        maxOfferAmountMinor: integer(formData, 'maxOfferAmountMinor'),
      },
    });
    const { done, messages } = await localized('recovery.done.policySaved');
    return approvalActionState(result, done, messages);
  });
}

export async function detectRecoveryOpportunity(formData: FormData): Promise<void> {
  return redirectGuard('/recovery', async () => {
    const orderId = required(formData, 'orderId');
    const result = await platformRequest<{
      result?: { opportunityId?: string };
      opportunityId?: string;
    }>(`/v1/recovery/detect/${encodeURIComponent(orderId)}`, {
      method: 'POST',
      idempotent: true,
    });
    if (result.kind !== 'success')
      redirect(`/recovery?message=${noticeCode(result, 'detected')}` as Route);
    const opportunityId = result.data.result?.opportunityId ?? result.data.opportunityId;
    redirect(
      (opportunityId
        ? `/recovery/${encodeURIComponent(opportunityId)}?message=detected`
        : '/recovery?message=detected') as Route,
    );
  });
}

export async function createRecoveryOffer(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  return approvalGuard('recovery.done.offerCreated', async () => {
    const opportunityId = required(formData, 'opportunityId');
    const offerType = required(formData, 'offerType');
    const body: Record<string, unknown> = {
      offerType,
      code: optional(formData, 'code'),
      expiresAt: required(formData, 'expiresAt'),
    };
    if (offerType === 'PERCENT') body.percentBasisPoints = integer(formData, 'percentBasisPoints');
    if (offerType === 'FIXED') {
      body.amountMinor = integer(formData, 'amountMinor');
      body.currency = required(formData, 'currency').toUpperCase();
    }
    const result = await platformRequest(
      `/v1/recovery/${encodeURIComponent(opportunityId)}/offers`,
      {
        method: 'POST',
        idempotent: true,
        approvalId: optional(formData, 'approvalId'),
        body,
      },
    );
    const { done, messages } = await localized('recovery.done.offerCreated');
    return approvalActionState(result, done, messages);
  });
}

export async function dispatchRecoveryAttempt(formData: FormData): Promise<void> {
  const opportunityId = optional(formData, 'opportunityId');
  return redirectGuard(
    opportunityId ? `/recovery/${encodeURIComponent(opportunityId)}` : '/recovery',
    async () => {
      const id = required(formData, 'opportunityId');
      const result = await platformRequest(`/v1/recovery/${encodeURIComponent(id)}/attempts`, {
        method: 'POST',
        idempotent: true,
        body: {
          conversationId: required(formData, 'conversationId'),
          channel: required(formData, 'channel'),
          body: required(formData, 'body'),
          offerId: optional(formData, 'offerId'),
        },
      });
      redirect(back(id, noticeCode(result, 'message_queued')));
    },
  );
}

export async function markRecoveryAttributed(formData: FormData): Promise<void> {
  const opportunityId = optional(formData, 'opportunityId');
  return redirectGuard(
    opportunityId ? `/recovery/${encodeURIComponent(opportunityId)}` : '/recovery',
    async () => {
      const id = required(formData, 'opportunityId');
      const result = await platformRequest(`/v1/recovery/${encodeURIComponent(id)}/recovered`, {
        method: 'POST',
        idempotent: true,
        body: { recoveredOrderId: required(formData, 'recoveredOrderId') },
      });
      redirect(back(id, noticeCode(result, 'attributed')));
    },
  );
}

export async function expireRecoveryOpportunities(): Promise<void> {
  const result = await platformRequest('/v1/recovery/expire-due', {
    method: 'POST',
    idempotent: true,
  });
  redirect(`/recovery?message=${noticeCode(result, 'expired')}` as Route);
}

function back(opportunityId: string, code: string): Route {
  return `/recovery/${encodeURIComponent(opportunityId)}?message=${code}` as Route;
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
