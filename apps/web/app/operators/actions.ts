'use server';

import { redirect } from 'next/navigation';
import { platformRequest } from '../campaigns/platform-api';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail (including run summaries) is never echoed in the URL.
 */
function finish(result: { kind: string }, successCode: string): never {
  const code =
    result.kind === 'success'
      ? successCode
      : result.kind === 'authentication_required'
        ? 'sign_in'
        : result.kind === 'configuration_error'
          ? 'not_configured'
          : result.kind === 'approval_required'
            ? 'waiting_approval'
            : 'failed';
  redirect(`/operators?message=${code}`);
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Mode changes are HIGH risk on the API: the first submit parks for a second
 * person (the message says so); nothing changes until approval and replay
 * from Approvals.
 */
export async function setOperatorMode(formData: FormData): Promise<void> {
  const operatorId = required(formData, 'operatorId');
  const result = await platformRequest(
    `/v1/ai/operators/${encodeURIComponent(operatorId)}/config`,
    {
      method: 'PUT',
      idempotent: true,
      body: {
        mode: required(formData, 'mode') || 'OFF',
        channelTriggerEnabled: required(formData, 'channelTriggerEnabled') === 'true',
      },
    },
  );
  finish(result, 'mode_changed');
}

export async function setOperatorKillSwitch(formData: FormData): Promise<void> {
  const operatorId = required(formData, 'operatorId');
  const on = required(formData, 'on') === 'true';
  const result = await platformRequest(
    `/v1/ai/operators/${encodeURIComponent(operatorId)}/kill-switch`,
    { method: 'POST', idempotent: true, body: { on } },
  );
  finish(result, on ? 'kill_switch_on' : 'kill_switch_off');
}

export async function setTenantKillSwitch(formData: FormData): Promise<void> {
  const on = required(formData, 'on') === 'true';
  const result = await platformRequest('/v1/ai/operators/kill-switch', {
    method: 'POST',
    idempotent: true,
    body: { on },
  });
  finish(result, on ? 'all_stopped' : 'tenant_kill_switch_off');
}

export async function runOperator(formData: FormData): Promise<void> {
  const operatorId = required(formData, 'operatorId');
  const result = await platformRequest<{ summary: string }>(
    `/v1/ai/operators/${encodeURIComponent(operatorId)}/run`,
    { method: 'POST', body: { text: required(formData, 'text') } },
  );
  finish(result, 'run_recorded');
}

export async function resumeOperatorRun(formData: FormData): Promise<void> {
  const runId = required(formData, 'runId');
  const approvalId = required(formData, 'approvalId');
  const result = await platformRequest<{ summary: string }>(
    `/v1/ai/operators/runs/${encodeURIComponent(runId)}/resume`,
    {
      method: 'POST',
      body: approvalId ? { approvalId } : {},
    },
  );
  finish(result, 'run_updated');
}

export async function runOperatorEvals(formData: FormData): Promise<void> {
  const operatorId = required(formData, 'operatorId');
  const result = await platformRequest(
    `/v1/ai/operators/${encodeURIComponent(operatorId)}/evals/run`,
    { method: 'POST', body: {} },
  );
  finish(result, 'evals_recorded');
}
