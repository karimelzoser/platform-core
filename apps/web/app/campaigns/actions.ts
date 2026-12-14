'use server';

import { redirect } from 'next/navigation';
import { getLocale } from '../i18n/server';
import { translate, type MessageKey } from '../i18n/messages';
import { platformRequest } from './platform-api';

/*
 * Redirect notices carry codes, never raw text: the page translates the code
 * in the active locale, and provider detail is never echoed in the URL.
 */
function finish(result: Awaited<ReturnType<typeof platformRequest>>, successCode: string): never {
  const code =
    result.kind === 'success'
      ? successCode
      : result.kind === 'approval_required'
        ? 'waiting_approval'
        : result.kind === 'authentication_required'
          ? 'sign_in'
          : result.kind === 'configuration_error'
            ? 'not_configured'
            : 'failed';
  redirect(`/campaigns?message=${code}`);
}

class InvalidInput extends Error {}

/** Validation failures return to the page with a plain localised notice. */
async function guard(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof InvalidInput) redirect('/campaigns?message=invalid');
    throw error;
  }
}

export async function createCampaignAudience(formData: FormData): Promise<void> {
  return guard(async () => {
    const customerIds = (optional(formData, 'customerIds') ?? '')
      .split(/[\s,]+/u)
      .map((value) => value.trim())
      .filter(Boolean);
    const result = await platformRequest('/v1/campaigns/audiences', {
      method: 'POST',
      idempotent: true,
      body: {
        name: required(formData, 'name'),
        description: optional(formData, 'description'),
        segmentId: optional(formData, 'segmentId'),
        customerIds,
      },
    });
    finish(result, 'audience_created');
  });
}

export async function createCampaign(formData: FormData): Promise<void> {
  return guard(async () => {
    const result = await platformRequest('/v1/campaigns', {
      method: 'POST',
      idempotent: true,
      body: {
        audienceId: required(formData, 'audienceId'),
        templateId: optional(formData, 'templateId'),
        name: required(formData, 'name'),
        channel: required(formData, 'channel'),
        messageBody: required(formData, 'messageBody'),
        timezone: required(formData, 'timezone'),
        sendWindowStart: required(formData, 'sendWindowStart'),
        sendWindowEnd: required(formData, 'sendWindowEnd'),
        batchSize: integer(formData, 'batchSize', 1, 10000),
        rateLimitPerMinute: integer(formData, 'rateLimitPerMinute', 1, 100000),
        attributionWindowHours: integer(formData, 'attributionWindowHours', 1, 2160),
        costPerRecipientMinor: integer(formData, 'costPerRecipientMinor', 0, 100000000),
        currencyCode: required(formData, 'currencyCode'),
      },
    });
    finish(result, 'draft_created');
  });
}

export async function addCampaignSuppression(formData: FormData): Promise<void> {
  return guard(async () => {
    const result = await platformRequest('/v1/campaigns/suppressions', {
      method: 'POST',
      idempotent: true,
      body: {
        customerId: required(formData, 'customerId'),
        channel: required(formData, 'channel'),
        reason: required(formData, 'reason'),
      },
    });
    finish(result, 'suppressed');
  });
}

export async function scheduleCampaign(formData: FormData): Promise<void> {
  return guard(async () => {
    const campaignId = required(formData, 'campaignId');
    const scheduledAt = required(formData, 'scheduledAt');
    if (Number.isNaN(new Date(scheduledAt).getTime())) throw new InvalidInput('scheduledAt');
    const result = await platformRequest(
      `/v1/campaigns/${encodeURIComponent(campaignId)}/schedule`,
      {
        method: 'POST',
        idempotent: true,
        body: { scheduledAt: new Date(scheduledAt).toISOString() },
      },
    );
    finish(result, 'scheduled');
  });
}

export type CampaignOperation = 'launch' | 'pause' | 'resume' | 'cancel';

export interface CampaignOperationState {
  status: 'idle' | 'done' | 'waiting' | 'error';
  message?: string;
  approvalId?: string;
  operation?: CampaignOperation;
  campaignId?: string;
}

const DONE_KEYS: Record<CampaignOperation, MessageKey> = {
  launch: 'campaigns.done.launched',
  pause: 'campaigns.done.paused',
  resume: 'campaigns.done.resumed',
  cancel: 'campaigns.done.cancelled',
};

/*
 * One click on the real action. If a second person must approve, the backend
 * answers 202 and this returns "waiting" with the identifier for the page to
 * remember (never shown, never pasted). After approval, the same button
 * replays with that remembered id and finishes here.
 */
export async function runCampaignOperation(
  _state: CampaignOperationState,
  formData: FormData,
): Promise<CampaignOperationState> {
  const campaignId = required(formData, 'campaignId');
  const operation = required(formData, 'operation') as CampaignOperation;
  const locale = await getLocale();
  if (!['launch', 'pause', 'resume', 'cancel'].includes(operation)) {
    return { status: 'error', message: translate(locale, 'campaigns.error.operationUnavailable') };
  }
  const result = await platformRequest(
    `/v1/campaigns/${encodeURIComponent(campaignId)}/${operation}`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId'),
    },
  );
  if (result.kind === 'approval_required') {
    return {
      status: 'waiting',
      approvalId: result.approvalId,
      operation,
      campaignId,
      message: translate(locale, 'approvalForm.waiting'),
    };
  }
  if (result.kind === 'success') {
    return {
      status: 'done',
      operation,
      campaignId,
      message: translate(locale, DONE_KEYS[operation]),
    };
  }
  return {
    status: 'error',
    operation,
    campaignId,
    message: translate(
      locale,
      result.kind === 'authentication_required'
        ? 'approvalForm.error.signIn'
        : result.kind === 'configuration_error'
          ? 'approvalForm.error.notConfigured'
          : 'approvalForm.error.failed',
    ),
  };
}

export async function dispatchCampaignBatch(formData: FormData): Promise<void> {
  return guard(async () => {
    const campaignId = required(formData, 'campaignId');
    const result = await platformRequest(
      `/v1/campaigns/${encodeURIComponent(campaignId)}/dispatch`,
      {
        method: 'POST',
        idempotent: true,
      },
    );
    finish(result, 'batch_sent');
  });
}

export async function syncCampaignReceipts(formData: FormData): Promise<void> {
  return guard(async () => {
    const campaignId = required(formData, 'campaignId');
    const result = await platformRequest(
      `/v1/campaigns/${encodeURIComponent(campaignId)}/receipts/sync`,
      { method: 'POST', idempotent: true },
    );
    finish(result, 'receipts_synced');
  });
}

export async function attributeCampaignConversion(formData: FormData): Promise<void> {
  return guard(async () => {
    const campaignId = required(formData, 'campaignId');
    const result = await platformRequest(
      `/v1/campaigns/${encodeURIComponent(campaignId)}/attributions`,
      {
        method: 'POST',
        idempotent: true,
        body: { orderId: required(formData, 'orderId') },
      },
    );
    finish(result, 'attributed');
  });
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  if (typeof value !== 'string' || !value.trim()) throw new InvalidInput(name);
  return value.trim();
}

function optional(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integer(formData: FormData, name: string, min: number, max: number): number {
  const value = Number(required(formData, name));
  if (!Number.isInteger(value) || value < min || value > max) throw new InvalidInput(name);
  return value;
}
