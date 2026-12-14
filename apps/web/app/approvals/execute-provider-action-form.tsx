'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { executeProviderActionApproval, type ExecuteApprovalState } from './actions';

const initialState: ExecuteApprovalState = {};

export function ExecuteProviderActionForm({ approvalId }: { approvalId: string }) {
  const { t } = useTranslations();
  const [state, action] = useActionState(executeProviderActionApproval, initialState);
  return (
    <form action={action} className="approval-actions">
      <input type="hidden" name="approvalId" value={approvalId} />
      <button type="submit">{t('approvals.runNow')}</button>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.completed ? (
        <p className="merge-success" role="status">
          {t('common.done')}
        </p>
      ) : null}
    </form>
  );
}
