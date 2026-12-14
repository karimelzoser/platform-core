'use server';

import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { parseCustomerImportCsv } from './csv';
import { translate, type MessageKey } from '../../i18n/messages';
import { getLocale } from '../../i18n/server';

// User-visible errors follow the request locale.
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

export interface ImportState {
  error?: string;
  count?: number;
}

export async function importCustomers(
  _state: ImportState,
  formData: FormData,
): Promise<ImportState> {
  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0 || file.size > 500_000)
    return { error: await tr('customerImport.error.file') };
  const parsed = parseCustomerImportCsv(await file.text());
  if (!('customers' in parsed)) return { error: await tr(parsed.errorKey) };
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { error: await tr('customerImport.error.signIn') };
  try {
    const response = await fetch(new URL('/v1/customers/import', baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify({ customers: parsed.customers }),
    });
    if (!response.ok) return { error: await tr('customerImport.error.failed') };
    return { count: parsed.customers.length };
  } catch {
    return { error: await tr('customerDetail.apiUnavailable') };
  }
}
