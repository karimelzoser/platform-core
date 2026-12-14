'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { translate, type MessageKey, type MessageParams } from '../i18n/messages';
import { getLocale } from '../i18n/server';
import { platformRequest } from './platform-api';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed. Approval/validation errors return
 * catalog strings in the request locale.
 */
class InvalidInput extends Error {}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  if (typeof value !== 'string' || value.trim() === '') throw new InvalidInput(name);
  return value.trim();
}

async function localized(doneKey: MessageKey, params?: MessageParams) {
  const locale = await getLocale();
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return { locale, done: translate(locale, doneKey, params), messages };
}

function optional(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

interface CurrentSetup {
  current: {
    organizationProfile: { profileOwnerMembershipId: string | null };
    automations: readonly {
      automationId: string;
      name: string;
      description: string | null;
      definition: unknown;
    }[];
  };
}

/**
 * Build typed bundle items from the plain form. Automation drafts are
 * snapshotted from the server's current state (never round-tripped through
 * form fields), and the profile owner is preserved as-is.
 */
async function buildItems(formData: FormData): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  const includeOrganization = optional(formData, 'includeOrganization') === 'on';
  const includeBusiness = optional(formData, 'includeBusiness') === 'on';
  const automationIds = formData
    .getAll('automationIds')
    .filter((value): value is string => typeof value === 'string' && value !== '');

  let current: CurrentSetup['current'] | null = null;
  if (includeOrganization || automationIds.length > 0) {
    const result = await platformRequest<CurrentSetup>('/v1/configuration');
    if (result.kind === 'success') current = result.data.current;
  }

  if (includeOrganization) {
    items.push({
      kind: 'organization_profile',
      name: required(formData, 'organizationName'),
      locale: required(formData, 'organizationLocale'),
      timezone: required(formData, 'organizationTimezone'),
      profileOwnerMembershipId: current?.organizationProfile.profileOwnerMembershipId ?? null,
    });
  }
  if (includeBusiness) {
    items.push({
      kind: 'business_profile',
      countryCode: required(formData, 'countryCode'),
      currencyCode: required(formData, 'currencyCode'),
      timezone: required(formData, 'businessTimezone'),
      locale: required(formData, 'businessLocale'),
      industryCode: required(formData, 'industryCode'),
      customerModel: required(formData, 'customerModel'),
      commerceModel: required(formData, 'commerceModel'),
      monthlyOrderVolumeBand: required(formData, 'monthlyOrderVolumeBand'),
      monthlyConversationVolumeBand: required(formData, 'monthlyConversationVolumeBand'),
      goals: formData
        .getAll('goals')
        .filter((value): value is string => typeof value === 'string' && value !== ''),
    });
  }
  for (const automationId of automationIds) {
    const automation = current?.automations.find((entry) => entry.automationId === automationId);
    if (!automation) continue;
    items.push({
      kind: 'automation_draft',
      automationId: automation.automationId,
      name: automation.name,
      description: automation.description,
      definition: automation.definition,
    });
  }
  return items;
}

function finish(
  result: Awaited<ReturnType<typeof platformRequest>>,
  success: string,
  bundleId?: string,
): never {
  const code =
    result.kind === 'success'
      ? success
      : result.kind === 'authentication_required'
        ? 'sign_in'
        : result.kind === 'configuration_error'
          ? 'not_configured'
          : result.kind === 'approval_required'
            ? 'waiting_approval'
            : 'failed';
  redirect(
    `/configuration?message=${code}${bundleId ? `&bundle=${encodeURIComponent(bundleId)}` : ''}`,
  );
}

/** Redirect-form actions: missing fields become the invalid notice. */
async function guard(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof InvalidInput) redirect('/configuration?message=invalid');
    throw error;
  }
}

export async function createSetupVersion(formData: FormData): Promise<void> {
  await guard(() => createSetupVersionInner(formData));
}

async function createSetupVersionInner(formData: FormData): Promise<void> {
  const items = await buildItems(formData);
  const result = await platformRequest<{ result: { bundleId: string; errors: string[] } }>(
    '/v1/configuration/bundles',
    {
      method: 'POST',
      idempotent: true,
      body: { name: required(formData, 'name'), items },
    },
  );
  if (result.kind === 'success' && result.data.result.errors.length > 0) {
    finish(result, 'version_saved_problems', result.data.result.bundleId);
  }
  finish(
    result,
    'version_saved',
    result.kind === 'success' ? result.data.result.bundleId : undefined,
  );
}

export async function createSetupVersionFromBlueprint(formData: FormData): Promise<void> {
  await guard(() => createSetupVersionFromBlueprintInner(formData));
}

async function createSetupVersionFromBlueprintInner(formData: FormData): Promise<void> {
  const result = await platformRequest<{ result: { bundleId: string; errors: string[] } }>(
    '/v1/configuration/bundles',
    {
      method: 'POST',
      idempotent: true,
      body: {
        name: required(formData, 'name'),
        blueprintId: required(formData, 'blueprintId'),
      },
    },
  );
  finish(
    result,
    result.kind === 'success' && result.data.result.errors.length > 0
      ? 'version_saved_problems'
      : 'version_from_blueprint',
    result.kind === 'success' ? result.data.result.bundleId : undefined,
  );
}

export async function saveBlueprint(formData: FormData): Promise<void> {
  await guard(() => saveBlueprintInner(formData));
}

async function saveBlueprintInner(formData: FormData): Promise<void> {
  const items = await buildItems(formData);
  const result = await platformRequest<{ result: { errors: string[] } }>(
    '/v1/configuration/blueprints',
    {
      method: 'POST',
      idempotent: true,
      body: {
        name: required(formData, 'name'),
        description: optional(formData, 'description') || undefined,
        items,
      },
    },
  );
  if (result.kind === 'success' && result.data.result.errors.length > 0) {
    finish(result, 'blueprint_saved_problems');
  }
  finish(result, 'blueprint_saved');
}

export async function applySetupVersion(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const locale = await getLocale();
  let bundleId: string;
  try {
    bundleId = required(formData, 'bundleId');
  } catch {
    return { status: 'error', message: translate(locale, 'common.message.invalid') };
  }
  const result = await platformRequest<{ result: { status: string; version: number } }>(
    `/v1/configuration/bundles/${bundleId}/apply`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId') || undefined,
    },
  );
  if (result.kind === 'success' && result.data.result.status === 'FAILED') {
    return {
      status: 'error',
      message: translate(locale, 'configuration.error.applyStopped'),
    };
  }
  const { done, messages } =
    result.kind === 'success'
      ? await localized('configuration.done.applied', { version: result.data.result.version })
      : await localized('configuration.done.appliedPlain');
  return approvalActionState(result, done, messages);
}

export async function rollbackSetupVersion(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const locale = await getLocale();
  let bundleId: string;
  try {
    bundleId = required(formData, 'bundleId');
  } catch {
    return { status: 'error', message: translate(locale, 'common.message.invalid') };
  }
  const result = await platformRequest<{ result: { status: string; version: number } }>(
    `/v1/configuration/bundles/${bundleId}/rollback`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: optional(formData, 'approvalId') || undefined,
    },
  );
  if (result.kind === 'success' && result.data.result.status === 'FAILED') {
    return {
      status: 'error',
      message: translate(locale, 'configuration.error.rollbackStopped'),
    };
  }
  const { done, messages } = await localized('configuration.done.rolledBack');
  return approvalActionState(result, done, messages);
}

export interface ConfigurationPreview {
  summary: string;
  canApply: boolean;
  errors: string[];
  warnings: string[];
  blockedReasons: string[];
  approval: { plain: string };
  steps: readonly {
    sequence: number;
    label: string;
    change: string;
    lines: string[];
    effect: string;
    status: string;
    plain: string;
  }[];
  effects: { plain: string[] };
}

export interface ConfigurationPreviewState {
  error?: string;
  preview?: ConfigurationPreview;
}

/**
 * Preview (simulation) server action: asks the API for the exact apply-plan
 * trace. Previewing saves and applies nothing — the API endpoint is
 * read-only — so this never redirects or refreshes saved state.
 */
export async function previewConfiguration(
  _state: ConfigurationPreviewState,
  formData: FormData,
): Promise<ConfigurationPreviewState> {
  const locale = await getLocale();
  const bundleId = optional(formData, 'bundleId');
  const blueprintId = optional(formData, 'blueprintId');
  let body: Record<string, unknown>;
  try {
    body = bundleId
      ? { bundleId }
      : blueprintId
        ? { blueprintId }
        : { items: await buildItems(formData) };
  } catch (error) {
    if (error instanceof InvalidInput)
      return { error: translate(locale, 'common.message.invalid') };
    throw error;
  }
  const result = await platformRequest<ConfigurationPreview>('/v1/configuration/simulate', {
    method: 'POST',
    body,
  });
  if (result.kind !== 'success') {
    return {
      error: translate(
        locale,
        result.kind === 'authentication_required'
          ? 'common.message.signIn'
          : result.kind === 'configuration_error'
            ? 'common.message.notConfigured'
            : result.kind === 'approval_required'
              ? 'common.message.waitingApproval'
              : 'common.message.failed',
      ),
    };
  }
  return { preview: result.data };
}
