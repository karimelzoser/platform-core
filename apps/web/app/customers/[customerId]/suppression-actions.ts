'use server';

import { cookies } from 'next/headers';
import { translate, type MessageKey } from '../../i18n/messages';
import { getLocale } from '../../i18n/server';

// User-visible errors follow the request locale.
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

export interface SuppressionState {
  error?: string;
  suppressed?: boolean;
}

export async function suppressCustomerChannel(
  _state: SuppressionState,
  formData: FormData,
): Promise<SuppressionState> {
  const customerId = value(formData.get('customerId'));
  const channel = value(formData.get('channel'));
  const reason = value(formData.get('reason'));
  const idempotencyKey = value(formData.get('submissionId'));
  if (!customerId || !channel || !reason || !idempotencyKey)
    return { error: await tr('customerDetail.error.optOutFields') };

  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { error: await tr('customerDetail.error.optOutSignIn') };
  try {
    const response = await fetch(
      new URL(`/v1/customers/${encodeURIComponent(customerId)}/suppressions`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
          'x-tenant-id': tenantId,
        },
        body: JSON.stringify({ channel, reason }),
      },
    );
    if (!response.ok) return { error: await tr('customerDetail.error.optOutFailed') };
    return { suppressed: true };
  } catch {
    return { error: await tr('customerDetail.apiUnavailable') };
  }
}

function value(input: unknown): string | undefined {
  return typeof input === 'string' && input.trim() ? input.trim() : undefined;
}
