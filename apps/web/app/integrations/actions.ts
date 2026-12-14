'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

// User-visible errors follow the request locale.
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

const refreshPath = revalidatePath as (path: string) => void;

export interface IntegrationActionState {
  error?: string;
  completed?: string;
}

export async function requestConnectionHealth(
  _previousState: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  const connectionId = idFrom(formData);
  if (!connectionId) return { error: await tr('integrations.error.notIdentified') };
  return sendConnectionCommand(
    connectionId,
    '/health-check',
    undefined,
    'integrations.done.healthCheck',
  );
}

export async function requestInitialSync(
  _previousState: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  const connectionId = idFrom(formData);
  if (!connectionId) return { error: await tr('integrations.error.notIdentified') };
  return sendConnectionCommand(
    connectionId,
    '/sync-runs',
    { kind: 'INITIAL', cursor: {} },
    'integrations.done.initialSync',
  );
}

export async function requestWebhookSubscription(
  _previousState: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  const connectionId = idFrom(formData);
  const callbackUrl = textFrom(formData, 'callbackUrl');
  if (!connectionId || !callbackUrl)
    return { error: await tr('integrations.error.callbackRequired') };
  try {
    if (new URL(callbackUrl).protocol !== 'https:')
      return { error: await tr('integrations.error.callbackHttps') };
  } catch {
    return { error: await tr('integrations.error.callbackInvalid') };
  }
  return sendConnectionCommand(
    connectionId,
    '/webhook-subscriptions',
    { callbackUrl },
    'integrations.done.webhook',
  );
}

export async function requestWebhookUnsubscription(
  _previousState: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  const connectionId = idFrom(formData);
  const subscriptionId = textFrom(formData, 'subscriptionId');
  if (!connectionId || !subscriptionId || subscriptionId.length !== 36)
    return { error: await tr('integrations.error.webhookNotIdentified') };
  return sendConnectionCommand(
    connectionId,
    `/webhook-subscriptions/${encodeURIComponent(subscriptionId)}/unregister`,
    undefined,
    'integrations.done.webhookRemoval',
  );
}

export async function requestDevelopmentProviderAction(
  _previousState: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  const connectionId = idFrom(formData);
  const connectorKey = textFrom(formData, 'connectorKey');
  const actionType =
    connectorKey === 'development-api'
      ? 'development.api.echo'
      : connectorKey === 'development-web-chat'
        ? 'development.web_chat.echo'
        : undefined;
  if (!connectionId || !actionType) return { error: await tr('integrations.error.devUnavailable') };
  return sendApprovalRequest(
    { connectionId, actionType, input: { source: 'developer-preview' } },
    'integrations.done.devAction',
  );
}

async function sendApprovalRequest(
  body: Record<string, unknown>,
  completed: MessageKey,
): Promise<IntegrationActionState> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { error: await tr('integrations.error.signInApproval') };
  try {
    const response = await fetch(new URL('/v1/approvals/provider-action-request', baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403)
      return { error: await tr('integrations.error.noApprovalPermission') };
    if (!response.ok) return { error: await tr('integrations.error.approvalFailed') };
  } catch {
    return { error: await tr('integrations.error.approvalUnavailable') };
  }
  refreshPath('/approvals');
  refreshPath('/integrations');
  return { completed: await tr(completed) };
}

async function sendConnectionCommand(
  connectionId: string,
  suffix: string,
  body: Record<string, unknown> | undefined,
  completed: MessageKey,
): Promise<IntegrationActionState> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { error: await tr('integrations.error.signInManage') };
  try {
    const response = await fetch(
      new URL(`/v1/integrations/connections/${encodeURIComponent(connectionId)}${suffix}`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-tenant-id': tenantId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    if (response.status === 401 || response.status === 403)
      return { error: await tr('integrations.error.noCommandPermission') };
    if (response.status === 409) return { error: await tr('integrations.error.commandConflict') };
    if (!response.ok) return { error: await tr('integrations.error.commandFailed') };
  } catch {
    return { error: await tr('integrations.error.unavailable') };
  }
  refreshPath('/integrations');
  return { completed: await tr(completed) };
}

function idFrom(formData: FormData): string | undefined {
  const value = formData.get('connectionId');
  return typeof value === 'string' && value.length === 36 ? value : undefined;
}

function textFrom(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
