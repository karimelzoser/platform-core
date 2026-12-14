'use server';

import { cookies } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { getLocale } from '../i18n/server';
import { translate, type MessageKey } from '../i18n/messages';

const refreshPath = revalidatePath as (path: string) => void;

// User-visible errors follow the request locale (cookie/profile/browser).
async function tr(key: MessageKey): Promise<string> {
  return translate(await getLocale(), key);
}

export async function decideApproval(formData: FormData): Promise<void> {
  const approvalId = formData.get('approvalId');
  const decision = formData.get('decision');
  if (typeof approvalId !== 'string' || (decision !== 'APPROVED' && decision !== 'REJECTED'))
    return;
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return;
  const response = await fetch(
    new URL(`/v1/approvals/${encodeURIComponent(approvalId)}/decision`, baseUrl),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify({ decision }),
    },
  );
  if (!response.ok) throw new Error('Approval decision could not be recorded');
  refreshPath('/approvals');
}

export interface ExecuteApprovalState {
  error?: string;
  completed?: boolean;
}

export async function executeMergeApproval(
  _state: ExecuteApprovalState,
  formData: FormData,
): Promise<ExecuteApprovalState> {
  const approvalId = formData.get('approvalId');
  if (typeof approvalId !== 'string' || !approvalId)
    return { error: await tr('approvals.error.invalidRequest') };

  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { error: await tr('approvals.error.signInFirst') };

  try {
    const response = await fetch(
      new URL(`/v1/approvals/${encodeURIComponent(approvalId)}/execute`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': `approval-execution:${approvalId}`,
          'x-tenant-id': tenantId,
        },
      },
    );
    if (!response.ok)
      return {
        error: await tr('approvals.error.mergeFailed'),
      };
    return { completed: true };
  } catch {
    return { error: await tr('approvals.error.unavailable') };
  }
}

export async function executeSlaPolicyApproval(
  _state: ExecuteApprovalState,
  formData: FormData,
): Promise<ExecuteApprovalState> {
  const approvalId = formData.get('approvalId');
  if (typeof approvalId !== 'string' || !approvalId)
    return { error: await tr('approvals.error.invalidRequest') };
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { error: await tr('approvals.error.signInFirst') };
  try {
    const response = await fetch(
      new URL(`/v1/approvals/${encodeURIComponent(approvalId)}/execute-sla-policy`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': `approval-execution:${approvalId}`,
          'x-tenant-id': tenantId,
        },
      },
    );
    if (!response.ok)
      return {
        error: await tr('approvals.error.policyCreateFailed'),
      };
    return { completed: true };
  } catch {
    return { error: await tr('approvals.error.unavailable') };
  }
}

export async function executeSlaPolicyArchiveApproval(
  _state: ExecuteApprovalState,
  formData: FormData,
): Promise<ExecuteApprovalState> {
  const approvalId = formData.get('approvalId');
  if (typeof approvalId !== 'string' || !approvalId)
    return { error: await tr('approvals.error.invalidRequest') };
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { error: await tr('approvals.error.signInFirst') };
  try {
    const response = await fetch(
      new URL(
        `/v1/approvals/${encodeURIComponent(approvalId)}/execute-sla-policy-archive`,
        baseUrl,
      ),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': `approval-execution:${approvalId}`,
          'x-tenant-id': tenantId,
        },
      },
    );
    if (!response.ok)
      return {
        error: await tr('approvals.error.policyArchiveFailed'),
      };
    return { completed: true };
  } catch {
    return { error: await tr('approvals.error.unavailable') };
  }
}

export async function executeProviderActionApproval(
  _state: ExecuteApprovalState,
  formData: FormData,
): Promise<ExecuteApprovalState> {
  const approvalId = formData.get('approvalId');
  if (typeof approvalId !== 'string' || !approvalId)
    return { error: await tr('approvals.error.invalidRequest') };
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { error: await tr('approvals.error.signInFirst') };
  try {
    const response = await fetch(
      new URL(`/v1/approvals/${encodeURIComponent(approvalId)}/execute-provider-action`, baseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'idempotency-key': `approval-execution:${approvalId}`,
          'x-tenant-id': tenantId,
        },
      },
    );
    if (!response.ok)
      return {
        error: await tr('approvals.error.providerActionFailed'),
      };
    refreshPath('/approvals');
    refreshPath('/integrations');
    return { completed: true };
  } catch {
    return { error: await tr('approvals.error.unavailable') };
  }
}

/*
 * Status of one approval, for the surface that asked for it. Uses the same
 * approvals list the inbox uses. Returns 'unknown' when this person cannot
 * read the list, so the caller keeps its waiting state instead of guessing.
 */
export async function checkApprovalStatus(
  approvalId: string,
): Promise<'REQUESTED' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CONSUMED' | 'unknown'> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return 'unknown';
  try {
    const response = await fetch(new URL('/v1/approvals', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
      cache: 'no-store',
    });
    if (!response.ok) return 'unknown';
    const items = (await response.json()) as { id: string; status: string }[];
    const found = items.find((item) => item.id === approvalId);
    if (!found) return 'unknown';
    return ['REQUESTED', 'APPROVED', 'REJECTED', 'EXPIRED', 'CONSUMED'].includes(found.status)
      ? (found.status as 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CONSUMED')
      : 'unknown';
  } catch {
    return 'unknown';
  }
}
