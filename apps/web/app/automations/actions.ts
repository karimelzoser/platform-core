'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';
import { buildAutomationDefinition } from './definition-builder';
import { coerceTestValues } from './test-values';
import { platformRequest } from './platform-api';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed. Approval/validation errors return
 * catalog strings in the request locale.
 */
function noticeCode(result: { kind: string }, success: string): string {
  if (result.kind === 'success') return success;
  if (result.kind === 'authentication_required') return 'sign_in';
  if (result.kind === 'configuration_error') return 'not_configured';
  if (result.kind === 'approval_required') return 'waiting_approval';
  return 'failed';
}

function finish(result: Awaited<ReturnType<typeof platformRequest>>, success: string): never {
  redirect(`/automations?message=${noticeCode(result, success)}`);
}

class InvalidInput extends Error {}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  if (typeof value !== 'string' || value.trim() === '') throw new InvalidInput(name);
  return value.trim();
}

async function localized(doneKey: MessageKey) {
  const locale = await getLocale();
  const messages: ApprovalActionMessages = {
    waiting: translate(locale, 'approvalForm.waiting'),
    signIn: translate(locale, 'approvalForm.error.signIn'),
    notConfigured: translate(locale, 'approvalForm.error.notConfigured'),
    failed: translate(locale, 'approvalForm.error.failed'),
  };
  return { locale, done: translate(locale, doneKey), messages };
}

function optional(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

export async function createAutomation(formData: FormData): Promise<void> {
  try {
    await createAutomationInner(formData);
  } catch (error) {
    if (error instanceof InvalidInput) redirect('/automations?message=invalid');
    throw error;
  }
}

async function createAutomationInner(formData: FormData): Promise<void> {
  const definition = buildAutomationDefinition({
    triggerEventType: required(formData, 'triggerEventType'),
    conditions: [1, 2].map((index) => ({
      field: optional(formData, `conditionField${String(index)}`),
      operator: optional(formData, `conditionOperator${String(index)}`) || 'equals',
      value: optional(formData, `conditionValue${String(index)}`),
    })),
    waitMinutes: Number(optional(formData, 'waitMinutes') || '0'),
    actionKey: required(formData, 'actionKey'),
    targetField: required(formData, 'targetField'),
    assigneeId: optional(formData, 'assigneeId'),
    slaPolicyId: optional(formData, 'slaPolicyId'),
    score: optional(formData, 'score') || '0',
    grade: optional(formData, 'grade') || 'UNKNOWN',
    leadStatus: optional(formData, 'leadStatus') || 'QUALIFYING',
    disqualificationReason: optional(formData, 'disqualificationReason'),
  });
  const result = await platformRequest<{ result: { errors: string[] } }>('/v1/automations', {
    method: 'POST',
    idempotent: true,
    body: {
      name: required(formData, 'name'),
      description: optional(formData, 'description') || undefined,
      definition,
    },
  });
  if (result.kind === 'success' && result.data.result.errors.length > 0) {
    redirect('/automations?message=draft_saved_problems');
  }
  finish(result, 'draft_saved');
}

export async function publishAutomation(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const { locale, done, messages } = await localized('automations.done.published');
  let automationId: string;
  try {
    automationId = required(formData, 'automationId');
  } catch {
    return { status: 'error', message: translate(locale, 'common.message.invalid') };
  }
  const result = await platformRequest(`/v1/automations/${automationId}/publish`, {
    method: 'POST',
    idempotent: true,
    approvalId: optional(formData, 'approvalId') || undefined,
  });
  return approvalActionState(result, done, messages);
}

export async function setAutomationEnabled(formData: FormData): Promise<void> {
  let automationId: string;
  let enabled: boolean;
  try {
    automationId = required(formData, 'automationId');
    enabled = required(formData, 'enabled') === 'true';
  } catch (error) {
    if (error instanceof InvalidInput) redirect('/automations?message=invalid');
    throw error;
  }
  const result = await platformRequest(
    `/v1/automations/${automationId}/${enabled ? 'enable' : 'disable'}`,
    { method: 'POST', idempotent: true },
  );
  finish(result, enabled ? 'turned_on' : 'turned_off');
}

export interface AutomationTestRun {
  summary: string;
  outcome: string;
  errors: string[];
  warnings: string[];
  trace: readonly { sequence: number; plain: string }[];
  wouldExecute: readonly { label: string; action: string; approvalRequired: boolean }[];
}

export interface AutomationTestRunState {
  error?: string;
  result?: AutomationTestRun;
}

/**
 * Test-run server action: sends the synthetic trigger values to the API's
 * side-effect-free test-run. Nothing is saved and no action runs for real,
 * so this never redirects or refreshes saved state.
 */
export async function testAutomation(
  _state: AutomationTestRunState,
  formData: FormData,
): Promise<AutomationTestRunState> {
  const locale = await getLocale();
  let automationId: string;
  try {
    automationId = required(formData, 'automationId');
  } catch {
    return { error: translate(locale, 'common.message.invalid') };
  }
  const source = optional(formData, 'source') || 'draft';
  const triggerEventType = optional(formData, 'triggerEventType');
  const catalog = await platformRequest<{
    triggers: readonly {
      eventType: string;
      fields: readonly { name: string; type: string }[];
    }[];
  }>('/v1/automations/catalog');
  const fields =
    catalog.kind === 'success'
      ? (catalog.data.triggers.find((trigger) => trigger.eventType === triggerEventType)?.fields ??
        [])
      : [];
  const entries: [string, string][] = [];
  for (const [name, value] of formData.entries()) {
    if (name.startsWith('value:') && typeof value === 'string') {
      entries.push([name.slice('value:'.length), value]);
    }
  }
  const result = await platformRequest<AutomationTestRun>('/v1/automations/test-run', {
    method: 'POST',
    body: { automationId, source, values: coerceTestValues(fields, entries) },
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
  return { result: result.data };
}
