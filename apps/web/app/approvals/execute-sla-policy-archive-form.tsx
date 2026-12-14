'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { executeSlaPolicyArchiveApproval, type ExecuteApprovalState } from './actions';

const initialState: ExecuteApprovalState = {};

export function ExecuteSlaPolicyArchiveForm({ approvalId }: { approvalId: string }) {
  const { t } = useTranslations();
  const [state, action] = useActionState(executeSlaPolicyArchiveApproval, initialState);
  return (
    <form action={action} className="approval-actions">
      <input type="hidden" name="approvalId" value={approvalId} />
      <button type="submit">{t('approvals.archivePolicyNow')}</button>
      {state.error ? <p role="alert">{state.error}</p> : null}
      {state.completed ? <p role="status">{t('approvals.policyArchived')}</p> : null}
    </form>
  );
}
