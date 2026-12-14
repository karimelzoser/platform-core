'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';

const refreshPath = revalidatePath as (path: string) => void;

/**
 * Mark the signed-in user's own read state for one conversation from the
 * inbox list. No user id is sent: the API binds the row to the actor.
 */
export async function setConversationReadState(formData: FormData): Promise<void> {
  const conversationId = formData.get('conversationId');
  const state = formData.get('state');
  if (typeof conversationId !== 'string' || (state !== 'READ' && state !== 'UNREAD')) return;
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return;
  const response = await fetch(
    new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/read-state`, baseUrl),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify({ state }),
    },
  );
  if (!response.ok) throw new Error('Conversation read state could not be recorded');
  refreshPath('/inbox');
}
