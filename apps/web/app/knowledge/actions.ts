'use server';

import { redirect } from 'next/navigation';
import { platformRequest } from '../campaigns/platform-api';

/*
 * Redirect notices carry codes the page translates in the request locale;
 * raw API detail is never echoed.
 */
function finish(result: Awaited<ReturnType<typeof platformRequest>>, success: string): never {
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
  redirect(`/knowledge?message=${code}`);
}

function required(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

export async function createKnowledgeCollection(formData: FormData): Promise<void> {
  const result = await platformRequest('/v1/knowledge/collections', {
    method: 'POST',
    idempotent: true,
    body: {
      name: required(formData, 'name'),
      accessScope: required(formData, 'accessScope') || 'members',
    },
  });
  finish(result, 'collection_created');
}

export async function addKnowledgeDocument(formData: FormData): Promise<void> {
  const result = await platformRequest('/v1/knowledge/documents', {
    method: 'POST',
    idempotent: true,
    body: {
      collectionId: required(formData, 'collectionId'),
      title: required(formData, 'title'),
      content: required(formData, 'content'),
      accessScope: required(formData, 'accessScope') || 'members',
      language: required(formData, 'language') || 'unknown',
    },
  });
  finish(result, 'document_added');
}
