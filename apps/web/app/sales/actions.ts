'use server';

import { redirect } from 'next/navigation';
import { platformRequest } from './platform-api';

/*
 * Redirect notices carry codes, never raw text: the page translates the code
 * in the active locale, and provider detail is never echoed in the URL.
 */
function finish(result: Awaited<ReturnType<typeof platformRequest>>, successCode: string): never {
  const code =
    result.kind === 'success'
      ? successCode
      : result.kind === 'approval_required'
        ? 'waiting_approval'
        : result.kind === 'authentication_required'
          ? 'sign_in'
          : result.kind === 'configuration_error'
            ? 'not_configured'
            : 'failed';
  redirect(`/sales?message=${code}`);
}

class InvalidInput extends Error {}

/** Validation failures return to the page with a plain localised notice. */
async function guard(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof InvalidInput) redirect('/sales?message=invalid');
    throw error;
  }
}

export async function createSalesPipeline(formData: FormData): Promise<void> {
  return guard(async () => {
    const names = strings(formData, 'stageName');
    const probabilities = strings(formData, 'stageProbabilityPercent');
    const terminals = strings(formData, 'stageTerminalKind');
    if (
      names.length === 0 ||
      names.length !== probabilities.length ||
      names.length !== terminals.length
    ) {
      throw new InvalidInput();
    }

    const stages = names.map((name, index) => {
      const probabilityText = probabilities.at(index);
      const terminalKind = terminals.at(index);
      if (probabilityText === undefined || terminalKind === undefined) {
        throw new InvalidInput();
      }
      const probability = Number(probabilityText);
      if (!Number.isFinite(probability) || probability < 0 || probability > 100) {
        throw new InvalidInput();
      }
      if (terminalKind !== 'OPEN' && terminalKind !== 'WON' && terminalKind !== 'LOST') {
        throw new InvalidInput();
      }
      return { name, probabilityBps: Math.round(probability * 100), terminalKind };
    });

    if (!stages.some((stage) => stage.terminalKind === 'WON')) {
      throw new InvalidInput();
    }
    if (!stages.some((stage) => stage.terminalKind === 'LOST')) {
      throw new InvalidInput();
    }

    const result = await platformRequest('/v1/sales/pipelines', {
      method: 'POST',
      idempotent: true,
      body: {
        name: required(formData, 'name'),
        description: optional(formData, 'description'),
        isDefault: formData.get('isDefault') === 'on',
        stages,
      },
    });
    finish(result, 'pipeline_created');
  });
}

export async function createSalesLead(formData: FormData): Promise<void> {
  return guard(async () => {
    const result = await platformRequest('/v1/sales/leads', {
      method: 'POST',
      idempotent: true,
      body: {
        customerId: required(formData, 'customerId'),
        source: required(formData, 'source'),
      },
    });
    finish(result, 'lead_created');
  });
}

export async function qualifySalesLead(formData: FormData): Promise<void> {
  return guard(async () => {
    const leadId = required(formData, 'leadId');
    const status = required(formData, 'status');
    const result = await platformRequest(
      `/v1/sales/leads/${encodeURIComponent(leadId)}/qualification`,
      {
        method: 'POST',
        idempotent: true,
        body: {
          score: integer(formData, 'score', 0, 100),
          grade: required(formData, 'grade'),
          status,
          notes: optional(formData, 'notes'),
          disqualificationReason:
            status === 'DISQUALIFIED' ? required(formData, 'reason') : undefined,
        },
      },
    );
    finish(result, 'qualification_updated');
  });
}

export async function createSalesOpportunity(formData: FormData): Promise<void> {
  return guard(async () => {
    const [pipelineId, stageId] = splitStage(required(formData, 'pipelineStage'));
    const result = await platformRequest('/v1/sales/opportunities', {
      method: 'POST',
      idempotent: true,
      body: {
        customerId: required(formData, 'customerId'),
        leadId: optional(formData, 'leadId'),
        pipelineId,
        stageId,
        name: required(formData, 'name'),
        currencyCode: required(formData, 'currencyCode').toUpperCase(),
        expectedValueMinor: integer(formData, 'expectedValueMinor', 0),
        expectedCloseDate: optional(formData, 'expectedCloseDate'),
      },
    });
    finish(result, 'opportunity_created');
  });
}

export async function moveSalesOpportunity(formData: FormData): Promise<void> {
  return guard(async () => {
    const opportunityId = required(formData, 'opportunityId');
    const result = await platformRequest(
      `/v1/sales/opportunities/${encodeURIComponent(opportunityId)}/stage`,
      {
        method: 'POST',
        idempotent: true,
        body: {
          stageId: required(formData, 'stageId'),
          reason: optional(formData, 'reason'),
        },
      },
    );
    finish(result, 'stage_updated');
  });
}

export async function closeSalesOpportunity(formData: FormData): Promise<void> {
  return guard(async () => {
    const opportunityId = required(formData, 'opportunityId');
    const status = required(formData, 'status');
    if (status !== 'WON' && status !== 'LOST') {
      throw new InvalidInput();
    }

    const reason = optional(formData, 'reason');
    const orderId = status === 'WON' ? optional(formData, 'orderId') : undefined;
    if (status === 'LOST' && !reason) throw new InvalidInput();

    const result = await platformRequest(
      `/v1/sales/opportunities/${encodeURIComponent(opportunityId)}/close`,
      {
        method: 'POST',
        idempotent: true,
        body: {
          status,
          stageId: required(formData, 'stageId'),
          reason,
          ...(orderId ? { orderId } : {}),
        },
      },
    );
    finish(result, status === 'WON' ? 'marked_won' : 'marked_lost');
  });
}

export async function addSalesActivity(formData: FormData): Promise<void> {
  return guard(async () => {
    const result = await platformRequest('/v1/sales/activities', {
      method: 'POST',
      idempotent: true,
      body: {
        customerId: required(formData, 'customerId'),
        opportunityId: optional(formData, 'opportunityId'),
        leadId: optional(formData, 'leadId'),
        type: required(formData, 'type'),
        subject: required(formData, 'subject'),
        body: optional(formData, 'body'),
        dueAt: optionalDateTime(formData, 'dueAt'),
      },
    });
    finish(result, 'activity_created');
  });
}

export async function completeSalesActivity(formData: FormData): Promise<void> {
  return guard(async () => {
    const activityId = required(formData, 'activityId');
    const result = await platformRequest(
      `/v1/sales/activities/${encodeURIComponent(activityId)}/complete`,
      {
        method: 'POST',
        idempotent: true,
      },
    );
    finish(result, 'activity_completed');
  });
}

function required(formData: FormData, key: string): string {
  const value = optional(formData, key);
  if (!value) throw new InvalidInput(key);
  return value;
}

function optional(formData: FormData, key: string): string | undefined {
  const value = formData.get(key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function strings(formData: FormData, key: string): string[] {
  return formData
    .getAll(key)
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim());
}

function integer(
  formData: FormData,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = Number(required(formData, key));
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidInput(key);
  }
  return value;
}

function splitStage(value: string): [string, string] {
  const [pipelineId, stageId, extra] = value.split(':');
  if (!pipelineId || !stageId || extra) throw new InvalidInput();
  return [pipelineId, stageId];
}

function optionalDateTime(formData: FormData, key: string): string | undefined {
  const value = optional(formData, key);
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new InvalidInput(key);
  return parsed.toISOString();
}
