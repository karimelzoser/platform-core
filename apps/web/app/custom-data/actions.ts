'use server';

import { redirect } from 'next/navigation';
import {
  approvalActionState,
  type ApprovalActionMessages,
  type ApprovalActionState,
} from '../approval-action-state';
import { translate, type MessageKey } from '../i18n/messages';
import { getLocale } from '../i18n/server';
import { platformRequest } from '../campaigns/platform-api';
import { slugifyKey } from './custom-data-format';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed. Approval errors return catalog strings
 * in the request locale.
 */
function noticeCode(result: { kind: string }, success: string): string {
  if (result.kind === 'success') return success;
  if (result.kind === 'authentication_required') return 'sign_in';
  if (result.kind === 'configuration_error') return 'not_configured';
  if (result.kind === 'approval_required') return 'waiting_approval';
  return 'failed';
}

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

/** One field definition from the plain form fields. */
function fieldBody(formData: FormData): Record<string, unknown> {
  const label = required(formData, 'fieldLabel');
  const type = required(formData, 'fieldType') || 'text';
  const options = required(formData, 'fieldOptions')
    .split(',')
    .map((option) => option.trim())
    .filter(Boolean);
  return {
    key: slugifyKey(label),
    label,
    type,
    required: formData.get('fieldRequired') === 'on',
    unique: formData.get('fieldUnique') === 'on',
    searchable: formData.get('fieldSearchable') === 'on',
    ...(type === 'select' ? { options } : {}),
    ...(type === 'relation'
      ? { relationTarget: required(formData, 'fieldRelationTarget') || 'customer' }
      : {}),
  };
}

/*
 * Schema changes and record delete are HIGH risk on the API: the first
 * submit parks for a second person and the form shows a plain waiting
 * state (ApprovalActionForm); nothing changes until approval, then the
 * same button finishes it. No identifier is ever shown or pasted.
 */
export async function createObjectType(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const name = required(formData, 'name');
  const result = await platformRequest('/v1/custom-data/object-types', {
    method: 'POST',
    idempotent: true,
    approvalId: approvalId(formData),
    body: { key: slugifyKey(name), name, fields: [fieldBody(formData)] },
  });
  const { done, messages } = await localized('customData.done.listCreated');
  return approvalActionState(result, done, messages);
}

export async function addField(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const objectTypeId = required(formData, 'objectTypeId');
  const result = await platformRequest(
    `/v1/custom-data/object-types/${encodeURIComponent(objectTypeId)}/fields`,
    {
      method: 'POST',
      idempotent: true,
      approvalId: approvalId(formData),
      body: fieldBody(formData),
    },
  );
  const { done, messages } = await localized('customData.done.fieldAdded');
  return approvalActionState(result, done, messages);
}

export async function deprecateField(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const objectTypeId = required(formData, 'objectTypeId');
  const fieldId = required(formData, 'fieldId');
  const result = await platformRequest(
    `/v1/custom-data/object-types/${encodeURIComponent(objectTypeId)}/fields/${encodeURIComponent(fieldId)}/deprecate`,
    { method: 'POST', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('customData.done.fieldRetired');
  return approvalActionState(result, done, messages);
}

export async function deleteRecord(
  _state: ApprovalActionState,
  formData: FormData,
): Promise<ApprovalActionState> {
  const objectTypeId = required(formData, 'objectTypeId');
  const recordId = required(formData, 'recordId');
  const result = await platformRequest(
    `/v1/custom-data/object-types/${encodeURIComponent(objectTypeId)}/records/${encodeURIComponent(recordId)}`,
    { method: 'DELETE', idempotent: true, approvalId: approvalId(formData) },
  );
  const { done, messages } = await localized('customData.done.recordDeleted');
  return approvalActionState(result, done, messages);
}

/** Record create is a normal write: one submit, plain result notice. */
export async function createRecord(formData: FormData): Promise<void> {
  const objectTypeId = required(formData, 'objectTypeId');
  const entries: [string, unknown][] = [];
  for (const [name, raw] of formData.entries()) {
    if (!name.startsWith('value:') || typeof raw !== 'string') continue;
    const key = name.slice('value:'.length);
    const type = required(formData, `type:${key}`);
    const text = raw.trim();
    if (!text) continue;
    entries.push([
      key,
      type === 'number' ? Number(text) : type === 'boolean' ? text === 'true' : text,
    ]);
  }
  const values: Record<string, unknown> = Object.fromEntries(entries);
  const result = await platformRequest(
    `/v1/custom-data/object-types/${encodeURIComponent(objectTypeId)}/records`,
    { method: 'POST', idempotent: true, body: { values } },
  );
  redirect(
    `/custom-data?typeId=${encodeURIComponent(objectTypeId)}&message=${noticeCode(result, 'record_added')}`,
  );
}
