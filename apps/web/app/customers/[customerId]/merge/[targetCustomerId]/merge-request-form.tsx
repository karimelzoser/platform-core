'use client';
import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { checkApprovalStatus } from '../../../../approvals/actions';
import {
  forgetPendingApproval,
  readPendingApproval,
  rememberPendingApproval,
} from '../../../../pending-approvals';
import { useTranslations } from '../../../../i18n/client';
import { requestMergeApproval, type MergeRequestState } from './actions';

const initialState: MergeRequestState = {};
const ACTION = 'crm.customer.merge';

/*
 * Asking for a merge approval in one click. The request is remembered in
 * this browser (never shown); once a second person approves, it finishes
 * from Approvals. Nobody copies an identifier.
 */
export function MergeRequestForm({
  sourceCustomerId,
  targetCustomerId,
}: {
  sourceCustomerId: string;
  targetCustomerId: string;
}) {
  const { t } = useTranslations();
  const [state, action] = useActionState(requestMergeApproval, initialState);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const pending = readPendingApproval(ACTION, sourceCustomerId);
    if (pending) setPendingId(pending.approvalId);
  }, [sourceCustomerId]);

  useEffect(() => {
    if (state.approvalId) {
      rememberPendingApproval({
        approvalId: state.approvalId,
        action: ACTION,
        resourceId: sourceCustomerId,
        requestedAt: new Date().toISOString(),
      });
      setPendingId(state.approvalId);
    }
  }, [state, sourceCustomerId]);

  async function check() {
    if (!pendingId) return;
    setChecking(true);
    const status = await checkApprovalStatus(pendingId);
    setChecking(false);
    if (status === 'APPROVED') {
      setNote(t('customerMerge.note.approved'));
    } else if (status === 'REJECTED' || status === 'EXPIRED') {
      forgetPendingApproval(ACTION, sourceCustomerId);
      setPendingId(null);
      setNote(
        status === 'REJECTED' ? t('customerMerge.note.rejected') : t('customerMerge.note.expired'),
      );
    } else if (status === 'CONSUMED') {
      forgetPendingApproval(ACTION, sourceCustomerId);
      setPendingId(null);
      setNote(t('customerMerge.note.done'));
    } else if (status === 'REQUESTED') {
      setNote(t('customerMerge.note.waiting'));
    } else {
      setNote(t('customerMerge.note.maybeApproved'));
    }
  }

  return (
    <form action={action} className="customer-form">
      <input type="hidden" name="sourceCustomerId" value={sourceCustomerId} />
      <input type="hidden" name="targetCustomerId" value={targetCustomerId} />
      <label>
        {t('customerMerge.reason')}
        <textarea name="reason" minLength={3} maxLength={1000} required />
      </label>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {pendingId ? (
        <p className="merge-success" role="status">
          {t('customerMerge.waiting')}
          <a href="/approvals">{t('shell.nav.approvals')}</a>.{' '}
          <button
            className="ds-button ds-button--secondary"
            disabled={checking}
            onClick={() => void check()}
            type="button"
          >
            {checking ? t('customerMerge.checking') : t('customerMerge.check')}
          </button>
        </p>
      ) : (
        <Submit />
      )}
      {note ? (
        <p className="identity-muted" role="status">
          {note}
        </p>
      ) : null}
    </form>
  );
}
function Submit() {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={pending}>
      {pending ? t('customerMerge.asking') : t('customerMerge.ask')}
    </button>
  );
}
