'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { executeSlaPolicyApproval, type ExecuteApprovalState } from './actions';

const initialState: ExecuteApprovalState = {};

export function ExecuteSlaPolicyForm({ approvalId }: { approvalId: string }) {
  const { t } = useTranslations();
  const [state, action] = useActionState(executeSlaPolicyApproval, initialState);
  return (
    <form action={action} className="approval-actions">
      <input type="hidden" name="approvalId" value={approvalId} />
      <button type="submit">{t('approvals.createPolicyNow')}</button>
      {state.error ? <p role="alert">{state.error}</p> : null}
      {state.completed ? <p role="status">{t('approvals.policyCreated')}</p> : null}
    </form>
  );
}
