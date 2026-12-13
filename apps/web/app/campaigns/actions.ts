'use server';

import { redirect } from 'next/navigation';
import { apiMessage, platformRequest } from './platform-api';

function finish(result: Awaited<ReturnType<typeof platformRequest>>, success: string): never {
  redirect(
    `/campaigns?message=${encodeURIComponent(
      result.kind === 'success' ? success : apiMessage(result),
    )}`,
  );
}

export async function createCampaignAudience(formData: FormData): Promise<void> {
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
  finish(result, 'Campaign audience created.');
}

export async function createCampaign(formData: FormData): Promise<void> {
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
  finish(result, 'Campaign draft created.');
}

export async function addCampaignSuppression(formData: FormData): Promise<void> {
  const result = await platformRequest('/v1/campaigns/suppressions', {
    method: 'POST',
    idempotent: true,
    body: {
      customerId: required(formData, 'customerId'),
      channel: required(formData, 'channel'),
      reason: required(formData, 'reason'),
    },
  });
  finish(result, 'Customer suppressed for this channel.');
}

export async function scheduleCampaign(formData: FormData): Promise<void> {
  const campaignId = required(formData, 'campaignId');
  const scheduledAt = required(formData, 'scheduledAt');
  const result = await platformRequest(`/v1/campaigns/${encodeURIComponent(campaignId)}/schedule`, {
    method: 'POST',
    idempotent: true,
    body: { scheduledAt: new Date(scheduledAt).toISOString() },
  });
  finish(result, 'Audience frozen and campaign scheduled.');
}

export async function requestCampaignApproval(formData: FormData): Promise<void> {
  const campaignId = required(formData, 'campaignId');
  const operation = required(formData, 'operation');
  const result = await platformRequest<{ approvalId: string }>(
    `/v1/campaigns/${encodeURIComponent(campaignId)}/approval-requests`,
    { method: 'POST', body: { operation } },
  );
  redirect(
    `/campaigns?message=${encodeURIComponent(
      result.kind === 'success'
        ? `Approval requested for ${operation}: ${result.data.approvalId}. A second operator approves it in Approvals, then paste the ID below.`
        : apiMessage(result),
    )}`,
  );
}

async function campaignOperation(
  formData: FormData,
  operation: 'launch' | 'pause' | 'resume' | 'cancel' | 'dispatch',
  success: string,
): Promise<void> {
  const campaignId = required(formData, 'campaignId');
  const result = await platformRequest(
    `/v1/campaigns/${encodeURIComponent(campaignId)}/${operation}`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId'),
    },
  );
  finish(result, success);
}

export async function launchCampaign(formData: FormData): Promise<void> {
  await campaignOperation(formData, 'launch', 'Campaign launched.');
}

export async function pauseCampaign(formData: FormData): Promise<void> {
  await campaignOperation(formData, 'pause', 'Campaign paused.');
}

export async function resumeCampaign(formData: FormData): Promise<void> {
  await campaignOperation(formData, 'resume', 'Campaign resumed.');
}

export async function cancelCampaign(formData: FormData): Promise<void> {
  await campaignOperation(formData, 'cancel', 'Campaign cancelled.');
}

export async function dispatchCampaignBatch(formData: FormData): Promise<void> {
  await campaignOperation(
    formData,
    'dispatch',
    'Batch dispatched through Messaging. Sync receipts to refresh delivery state.',
  );
}

export async function syncCampaignReceipts(formData: FormData): Promise<void> {
  const campaignId = required(formData, 'campaignId');
  const result = await platformRequest(
    `/v1/campaigns/${encodeURIComponent(campaignId)}/receipts/sync`,
    { method: 'POST', idempotent: true },
  );
  finish(result, 'Delivery receipts synced from Messaging.');
}

export async function attributeCampaignConversion(formData: FormData): Promise<void> {
  const campaignId = required(formData, 'campaignId');
  const result = await platformRequest(
    `/v1/campaigns/${encodeURIComponent(campaignId)}/attributions`,
    {
      method: 'POST',
      idempotent: true,
      body: { orderId: required(formData, 'orderId') },
    },
  );
  finish(result, 'Conversion attributed to the campaign.');
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function optional(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integer(formData: FormData, name: string, min: number, max: number): number {
  const value = Number(required(formData, name));
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}`);
  return value;
}
