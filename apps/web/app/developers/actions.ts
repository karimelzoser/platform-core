'use server';

import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { platformRequest } from '../campaigns/platform-api';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/*
 * User-visible messages follow the request locale; raw API detail is never
 * echoed. The one-time secret note is API data and is shown as returned.
 */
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

interface CommandResponse {
  result: { secretOnce?: string | null; secretNote?: string };
}

/*
 * Key create/revoke and webhook create/rotate-secret are HIGH risk on
 * the API: the first submit parks for a second person and the form
 * shows a plain waiting state; the secret comes back once, on the
 * executed completion, and is shown once in the form. Disable/enable
 * and test-send are normal writes using the same form for consistency.
 */

export async function createApiKey(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const scopes = formData
    .getAll('scopes')
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  const expiresAt = required(formData, 'expiresAt');
  const result = await platformRequest<CommandResponse>('/v1/developer/api-keys', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: {
      name: required(formData, 'name'),
      scopes,
      ...(expiresAt ? { expiresAt: new Date(`${expiresAt}T23:59:59Z`).toISOString() } : {}),
    },
  });
  const keyCreated = await localized('developers.done.keyCreated');
  const state = approvalActionState(result, keyCreated.done, keyCreated.messages);
  if (result.kind === 'success' && result.data.result.secretOnce)
    return { ...state, secretOnce: result.data.result.secretOnce };
  if (result.kind === 'success' && result.data.result.secretNote)
    return { ...state, message: result.data.result.secretNote };
  return state;
}

export async function revokeApiKey(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const keyId = required(formData, 'keyId');
  const result = await platformRequest(
    `/v1/developer/api-keys/${encodeURIComponent(keyId)}/revoke`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('developers.done.keyRevoked');
  return approvalActionState(result, done, messages);
}

export async function createWebhook(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const eventTypes = formData
    .getAll('eventTypes')
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  const result = await platformRequest<CommandResponse>('/v1/developer/webhooks', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: {
      name: required(formData, 'name'),
      url: required(formData, 'url'),
      eventTypes,
    },
  });
  const webhookCreated = await localized('developers.done.webhookCreated');
  const state = approvalActionState(result, webhookCreated.done, webhookCreated.messages);
  if (result.kind === 'success' && result.data.result.secretOnce)
    return { ...state, secretOnce: result.data.result.secretOnce };
  if (result.kind === 'success' && result.data.result.secretNote)
    return { ...state, message: result.data.result.secretNote };
  return state;
}

export async function rotateWebhookSecret(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const subscriptionId = required(formData, 'subscriptionId');
  const result = await platformRequest<CommandResponse>(
    `/v1/developer/webhooks/${encodeURIComponent(subscriptionId)}/rotate-secret`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const rotated = await localized('developers.done.secretRotated');
  const state = approvalActionState(result, rotated.done, rotated.messages);
  if (result.kind === 'success' && result.data.result.secretOnce)
    return { ...state, secretOnce: result.data.result.secretOnce };
  if (result.kind === 'success' && result.data.result.secretNote)
    return { ...state, message: result.data.result.secretNote };
  return state;
}

export async function setWebhookStatus(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const subscriptionId = required(formData, 'subscriptionId');
  const status = required(formData, 'status');
  const result = await platformRequest(
    `/v1/developer/webhooks/${encodeURIComponent(subscriptionId)}/${status === 'disabled' ? 'disable' : 'enable'}`,
    { method: 'POST', idempotent: true },
  );
  const { done, messages } = await localized(
    status === 'disabled' ? 'developers.done.webhookDisabled' : 'developers.done.webhookEnabled',
  );
  return approvalActionState(result, done, messages);
}

export async function testWebhook(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const subscriptionId = required(formData, 'subscriptionId');
  const result = await platformRequest(
    `/v1/developer/webhooks/${encodeURIComponent(subscriptionId)}/test`,
    { method: 'POST', idempotent: true },
  );
  const { done, messages } = await localized('developers.done.testQueued');
  return approvalActionState(result, done, messages);
}
