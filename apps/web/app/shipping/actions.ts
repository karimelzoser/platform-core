'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';

/* Action errors return catalog strings in the request locale; raw API
 * detail is never echoed. The rescue summary sent to the API stays the
 * fixed English record text from the controls. */
async function errorState(key: MessageKey): Promise<ShippingActionState> {
  const locale = await getLocale();
  return { error: translate(locale, key) };
}

const refreshPath = revalidatePath as (path: string) => void;

export interface ShippingActionState {
  error?: string;
  completed?: boolean;
}

export async function updateShippingRescueCase(
  _previous: ShippingActionState,
  formData: FormData,
): Promise<ShippingActionState> {
  const shipmentId = required(formData, 'shipmentId');
  const rescueCaseId = required(formData, 'rescueCaseId');
  const storeId = required(formData, 'storeId');
  const state = required(formData, 'state');
  const summary = required(formData, 'summary');
  if (!shipmentId || !rescueCaseId || !storeId || !state || !summary)
    return errorState('shipping.error.rescueContext');
  if (!['CONTACTED', 'RESOLVED'].includes(state))
    return errorState('shipping.error.rescueTransition');

  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId) return errorState('common.message.signIn');
  if (!baseUrl) return errorState('shipping.error.notConfigured');

  try {
    const response = await fetch(
      new URL(`/v1/shipping/rescue-cases/${rescueCaseId}/state`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-tenant-id': tenantId,
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ storeId, state, summary }),
      },
    );
    if (response.status === 401 || response.status === 403)
      return await errorState('shipping.error.sessionNotAllowed');
    if (!response.ok) return await errorState('shipping.error.rescueFailed');
  } catch {
    return await errorState('shipping.error.apiUnavailable');
  }

  refreshPath('/shipping');
  refreshPath(`/shipping/${shipmentId}`);
  return { completed: true };
}

function required(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
