'use server';

import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { translate, type MessageKey } from '../../i18n/messages';
import { getLocale } from '../../i18n/server';

// User-visible errors follow the request locale.
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

export interface CustomerCreationState {
  error?: string;
}

interface CreatedCustomerResponse {
  result: { customerId: string };
}

interface NewContactPoint {
  channel: 'EMAIL' | 'PHONE';
  value: string;
  label: string;
  isPrimary: true;
}

export async function createCustomer(
  _previousState: CustomerCreationState,
  formData: FormData,
): Promise<CustomerCreationState> {
  const token = (await cookies()).get('platform_access_token')?.value;
  const tenantId = (await cookies()).get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId) return { error: await tr('customerNew.error.signIn') };
  if (!baseUrl) return { error: await tr('customerNew.error.notConfigured') };

  const contactPoints: NewContactPoint[] = [
    contactPoint('EMAIL', formData.get('email'), 'Email'),
    contactPoint('PHONE', formData.get('phone'), 'Phone'),
  ].filter((contact): contact is NewContactPoint => contact !== undefined);
  const body = {
    displayName: optionalValue(formData.get('displayName')),
    firstName: optionalValue(formData.get('firstName')),
    lastName: optionalValue(formData.get('lastName')),
    companyName: optionalValue(formData.get('companyName')),
    preferredLanguage: optionalLanguage(formData.get('preferredLanguage')),
    timezone: optionalValue(formData.get('timezone')),
    contactPoints,
  };
  if (!body.displayName && !body.firstName && !body.lastName && !body.companyName) {
    return { error: await tr('customerNew.error.nameRequired') };
  }

  const suppliedKey = optionalValue(formData.get('submissionId'));
  let customerId: string;
  try {
    const response = await fetch(new URL('/v1/customers', baseUrl), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': suppliedKey ?? randomUUID(),
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) {
      return { error: await tr('customerNew.error.noPermission') };
    }
    if (response.status === 409) {
      return { error: await tr('customerNew.error.conflict') };
    }
    if (!response.ok) return { error: await tr('customerNew.error.saveFailed') };
    const result = (await response.json()) as CreatedCustomerResponse;
    if (!isCreatedCustomerResponse(result))
      return { error: await tr('customerNew.error.invalidResponse') };
    customerId = result.result.customerId;
  } catch {
    return { error: await tr('customerNew.error.unavailable') };
  }
  redirect(`/customers/${customerId}`);
}

function contactPoint(
  channel: 'EMAIL' | 'PHONE',
  value: unknown,
  label: string,
): NewContactPoint | undefined {
  const normalized = optionalValue(value);
  return normalized ? { channel, value: normalized, label, isPrimary: true } : undefined;
}

function optionalValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function optionalLanguage(value: unknown): 'en' | 'ar' | undefined {
  return value === 'en' || value === 'ar' ? value : undefined;
}

function isCreatedCustomerResponse(value: unknown): value is CreatedCustomerResponse {
  if (value === null || typeof value !== 'object') return false;
  const result = (value as { result?: unknown }).result;
  return (
    result !== null &&
    typeof result === 'object' &&
    typeof (result as { customerId?: unknown }).customerId === 'string'
  );
}
