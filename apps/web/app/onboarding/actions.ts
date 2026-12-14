'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { identityRequest } from '../identity-api';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed.
 */
function noticeCode(result: { kind: string }): string {
  return result.kind === 'authentication_required'
    ? 'sign_in'
    : result.kind === 'configuration_error'
      ? 'not_configured'
      : result.kind === 'approval_required'
        ? 'waiting_approval'
        : 'failed';
}

interface CreatedOrganization {
  organizationId: string;
  membershipId: string;
  userId: string;
}

export async function createOrganization(formData: FormData): Promise<void> {
  const name = required(formData, 'name');
  const slug = required(formData, 'slug');
  const locale = required(formData, 'locale') ?? 'en';
  const timezone = required(formData, 'timezone') ?? 'UTC';
  if (!name || !slug) {
    redirect('/organizations/new?message=name_slug_required');
  }

  const result = await identityRequest<CreatedOrganization>('/v1/identity/organizations', {
    tenant: false,
    method: 'POST',
    body: { name, slug, locale, timezone },
  });
  if (result.kind !== 'success') {
    redirect(`/organizations/new?message=${noticeCode(result)}`);
  }

  const store = await cookies();
  store.set('platform_tenant_id', result.data.organizationId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.APP_ENV === 'production',
    path: '/',
  });
  redirect('/onboarding?message=organization_created');
}

export async function saveBusinessProfile(formData: FormData): Promise<void> {
  const countryCode = upper(required(formData, 'countryCode'));
  const currencyCode = upper(required(formData, 'currencyCode'));
  const timezone = required(formData, 'timezone');
  const locale = required(formData, 'locale');
  const industryCode = upper(required(formData, 'industryCode'));
  const customerModel = required(formData, 'customerModel');
  const commerceModel = required(formData, 'commerceModel');
  const monthlyOrderVolumeBand = required(formData, 'monthlyOrderVolumeBand');
  const monthlyConversationVolumeBand = required(formData, 'monthlyConversationVolumeBand');
  const goals = formData
    .getAll('goals')
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean);

  if (
    !countryCode ||
    !currencyCode ||
    !timezone ||
    !locale ||
    !industryCode ||
    !customerModel ||
    !commerceModel ||
    !monthlyOrderVolumeBand ||
    !monthlyConversationVolumeBand ||
    goals.length === 0
  ) {
    redirect('/onboarding?message=profile_incomplete');
  }

  const result = await identityRequest('/v1/onboarding/profile', {
    method: 'POST',
    idempotent: true,
    body: {
      countryCode,
      currencyCode,
      timezone,
      locale,
      industryCode,
      customerModel,
      commerceModel,
      monthlyOrderVolumeBand,
      monthlyConversationVolumeBand,
      goals,
    },
  });

  if (result.kind !== 'success') {
    redirect(`/onboarding?message=${noticeCode(result)}`);
  }
  redirect('/onboarding?message=profile_saved');
}

export async function setOnboardingStep(formData: FormData): Promise<void> {
  const step = required(formData, 'step')?.toUpperCase();
  const status = required(formData, 'status')?.toUpperCase();
  if (
    (step !== 'TEAM' && step !== 'INTEGRATION') ||
    (status !== 'PENDING' && status !== 'SKIPPED')
  ) {
    redirect('/onboarding?message=invalid_step');
  }

  const result = await identityRequest(`/v1/onboarding/steps/${step.toLowerCase()}`, {
    method: 'POST',
    idempotent: true,
    body: { status },
  });
  if (result.kind !== 'success') {
    redirect(`/onboarding?message=${noticeCode(result)}`);
  }

  const code =
    step === 'TEAM'
      ? status === 'SKIPPED'
        ? 'team_deferred'
        : 'team_reopened'
      : status === 'SKIPPED'
        ? 'integration_deferred'
        : 'integration_reopened';
  redirect(`/onboarding?message=${code}`);
}

function required(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function upper(value: string | undefined): string | undefined {
  return value?.toUpperCase();
}
