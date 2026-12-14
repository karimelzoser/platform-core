'use server';

import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { translate, type MessageKey } from '../../i18n/messages';
import { getLocale } from '../../i18n/server';

// User-visible errors follow the request locale.
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

export interface SendConversationMessageState {
  error?: string;
  queued?: boolean;
}

export async function handoverConversation(formData: FormData): Promise<void> {
  const conversationId = formData.get('conversationId');
  const mode = formData.get('mode');
  if (
    typeof conversationId !== 'string' ||
    typeof mode !== 'string' ||
    !['AI', 'COPILOT', 'HUMAN', 'PAUSED'].includes(mode)
  )
    return;
  await postConversationCommand(conversationId, 'handover', { mode });
}

export async function assignConversation(formData: FormData): Promise<void> {
  const conversationId = formData.get('conversationId');
  const assigneeId = formData.get('assigneeId');
  if (typeof conversationId !== 'string' || typeof assigneeId !== 'string' || !assigneeId) return;
  await postConversationCommand(conversationId, 'assignment', { assigneeId });
}

export async function updateConversationStatus(formData: FormData): Promise<void> {
  const conversationId = formData.get('conversationId');
  const status = formData.get('status');
  if (
    typeof conversationId !== 'string' ||
    typeof status !== 'string' ||
    !['OPEN', 'CLOSED'].includes(status)
  )
    return;
  await postConversationCommand(conversationId, 'status', { status });
}

export async function sendConversationMessage(
  _previousState: SendConversationMessageState,
  formData: FormData,
): Promise<SendConversationMessageState> {
  const conversationId = formData.get('conversationId');
  const body = formData.get('body');
  const submissionId = formData.get('submissionId');
  const upload = formData.get('attachment');
  if (typeof conversationId !== 'string' || !conversationId) {
    return { error: await tr('conversation.error.notIdentified') };
  }
  if (typeof body !== 'string' || !body.trim())
    return { error: await tr('conversation.error.writeMessage') };
  if (body.length > 20_000) return { error: await tr('conversation.error.tooLong') };

  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId) return { error: await tr('conversation.error.signInSend') };
  if (!baseUrl) return { error: await tr('conversation.error.notConfigured') };

  try {
    const attachments = [] as unknown[];
    if (upload instanceof File && upload.size > 0) {
      if (upload.size > 700_000)
        return { error: await tr('conversation.error.attachmentTooLarge') };
      const mediaType = upload.type.startsWith('image/') ? 'IMAGE' : 'DOCUMENT';
      const mediaResponse = await fetch(new URL('/v1/media', baseUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-tenant-id': tenantId,
        },
        body: JSON.stringify({
          mediaType,
          contentType: upload.type || 'application/octet-stream',
          fileName: upload.name,
          bytesBase64: Buffer.from(await upload.arrayBuffer()).toString('base64'),
        }),
      });
      if (!mediaResponse.ok) return { error: await tr('conversation.error.attachmentFailed') };
      attachments.push(await mediaResponse.json());
    }
    const response = await fetch(
      new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/messages`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key':
            typeof submissionId === 'string' && submissionId ? submissionId : randomUUID(),
          'x-tenant-id': tenantId,
        },
        body: JSON.stringify({ body: body.trim(), attachments }),
      },
    );
    if (response.status === 401 || response.status === 403)
      return { error: await tr('conversation.error.noPermission') };
    if (response.status === 409) return { error: await tr('conversation.error.conflict') };
    if (!response.ok) return { error: await tr('conversation.error.queueFailed') };
  } catch {
    return { error: await tr('conversation.error.apiUnavailable') };
  }
  return { queued: true };
}

async function postConversationCommand(
  conversationId: string,
  command: 'handover' | 'assignment' | 'status',
  body: Record<string, string>,
): Promise<void> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return;
  const response = await fetch(
    new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/${command}`, baseUrl),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) throw new Error(`Conversation ${command} could not be recorded`);
}
