'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { checkApprovalStatus } from '../approvals/actions';
import { useTranslations } from '../i18n/client';
import type { MessageKey } from '../i18n/messages';
import {
  forgetPendingApproval,
  readPendingApproval,
  rememberPendingApproval,
} from '../pending-approvals';
import {
  runCampaignOperation,
  type CampaignOperation,
  type CampaignOperationState,
} from './actions';

const initialState: CampaignOperationState = { status: 'idle' };

const LABEL_KEYS: Record<CampaignOperation, MessageKey> = {
  launch: 'campaigns.operation.launch',
  pause: 'campaigns.operation.pause',
  resume: 'campaigns.operation.resume',
  cancel: 'campaigns.operation.cancel',
};

/*
 * Launch / pause / resume / cancel in one click, here. If a second person
 * must approve, this shows a plain waiting state and remembers the request
 * in this browser; once approved, the same button finishes the action.
 * Nobody copies an identifier.
 */
export function CampaignOperationButton({
  campaignId,
  operation,
}: {
  campaignId: string;
  operation: CampaignOperation;
}) {
  const { t } = useTranslations();
  const action = `campaigns.campaign.${operation}`;
  const [state, formAction] = useActionState(runCampaignOperation, initialState);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [approved, setApproved] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const pending = readPendingApproval(action, campaignId);
    if (pending) setPendingId(pending.approvalId);
  }, [action, campaignId]);

  useEffect(() => {
    if (state.status === 'waiting' && state.approvalId) {
      rememberPendingApproval({
        approvalId: state.approvalId,
        action,
        resourceId: campaignId,
        requestedAt: new Date().toISOString(),
      });
      setPendingId(state.approvalId);
      setApproved(false);
    }
    if (state.status === 'done') {
      forgetPendingApproval(action, campaignId);
      setPendingId(null);
      setApproved(false);
    }
  }, [state, action, campaignId]);

  async function check() {
    if (!pendingId) return;
    setChecking(true);
    const status = await checkApprovalStatus(pendingId);
    setChecking(false);
    if (status === 'APPROVED') {
      setApproved(true);
      setNote(t('approvalForm.approvedPress'));
    } else if (status === 'REJECTED' || status === 'EXPIRED') {
      forgetPendingApproval(action, campaignId);
      setPendingId(null);
      setNote(t(status === 'REJECTED' ? 'approvalForm.rejected' : 'approvalForm.expired'));
    } else if (status === 'REQUESTED') {
      setNote(t('approvalForm.stillWaiting'));
    } else {
      setNote(t('approvalForm.ifApprovedPress'));
      setApproved(true);
    }
  }

  if (state.status === 'done') {
    return (
      <p className="identity-muted" role="status">
        {state.message}
      </p>
    );
  }

  const waiting = Boolean(pendingId) && !approved;
  return (
    <div className="identity-form identity-form--compact">
      <form action={formAction}>
        <input type="hidden" name="campaignId" value={campaignId} />
        <input type="hidden" name="operation" value={operation} />
        {pendingId ? <input type="hidden" name="approvalId" value={pendingId} /> : null}
        <SubmitButton
          label={
            approved
              ? t('approvalForm.finishNow', { label: t(LABEL_KEYS[operation]) })
              : t(LABEL_KEYS[operation])
          }
          disabled={waiting}
          danger={operation === 'cancel'}
        />
      </form>
      {waiting ? (
        <p className="identity-muted" role="status">
          {t('approvalForm.waitingIn')} <a href="/approvals">{t('approvals.title')}</a>.{' '}
          <button
            className="ds-button ds-button--secondary"
            disabled={checking}
            onClick={() => void check()}
            type="button"
          >
            {checking ? t('approvalForm.checking') : t('approvalForm.check')}
          </button>
        </p>
      ) : null}
      {note ? (
        <p className="identity-muted" role="status">
          {note}
        </p>
      ) : null}
      {state.status === 'error' && state.message ? (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      ) : null}
    </div>
  );
}

function SubmitButton({
  label,
  disabled,
  danger,
}: {
  label: string;
  disabled: boolean;
  danger: boolean;
}) {
  const { pending } = useFormStatus();
  const { t } = useTranslations();
  return (
    <button
      className={`ds-button ${danger ? 'ds-button--danger' : 'ds-button--primary'}`}
      disabled={disabled || pending}
      type="submit"
    >
      {pending ? t('common.working') : label}
    </button>
  );
}
