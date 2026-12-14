'use client';

import { useActionState } from 'react';
import { ApprovalActionForm } from '../approval-action-form';
import { useTranslations } from '../i18n/client';
import { enumLabel } from '../i18n/enums';
import { formatNumber } from '../i18n/locale';
import {
  evaluateOrderDuplicates,
  queueOrderProviderAction,
  requestOrderCancellation,
  requestOrderConfirmation,
  requestOrderModification,
  respondOrderConfirmation,
  reviewOrderCancellation,
  reviewOrderDuplicate,
  reviewOrderModification,
  type OrderActionState,
} from './actions';

const initialState: OrderActionState = { status: 'idle' };

interface DuplicateCandidate {
  id: string;
  candidateOrderId: string;
  score: number;
  reasons: readonly string[];
  state: string;
}

interface ChangeRequest {
  id: string;
  kind: string;
  state: string;
  patch: Record<string, unknown>;
  reason: string | null;
}

interface Workflow {
  confirmationState: string;
  duplicateState: string;
  modificationState: string;
  cancellationState: string;
  providerSyncState: string;
  duplicates: readonly DuplicateCandidate[];
  changeRequests: readonly ChangeRequest[];
}

interface OrderWorkflowControlsProps {
  orderId: string;
  storeId: string;
  workflow: Workflow;
  permissions: readonly string[];
}

export function OrderWorkflowControls({
  orderId,
  storeId,
  workflow,
  permissions,
}: OrderWorkflowControlsProps) {
  const { locale, t } = useTranslations();
  const canConfirm = permissions.includes('commerce.orders.confirm');
  const canUpdate = permissions.includes('commerce.orders.update');
  const canCancel = permissions.includes('commerce.orders.cancel');
  const [confirmationState, confirmationAction] = useActionState(
    requestOrderConfirmation,
    initialState,
  );
  const [responseState, responseAction] = useActionState(respondOrderConfirmation, initialState);
  const [duplicateState, duplicateAction] = useActionState(evaluateOrderDuplicates, initialState);
  const [duplicateReviewState, duplicateReviewAction] = useActionState(
    reviewOrderDuplicate,
    initialState,
  );
  const [modificationState, modificationAction] = useActionState(
    requestOrderModification,
    initialState,
  );
  const [modificationReviewState, modificationReviewAction] = useActionState(
    reviewOrderModification,
    initialState,
  );
  const [cancellationState, cancellationAction] = useActionState(
    requestOrderCancellation,
    initialState,
  );

  return (
    <div className="order-workflow-grid">
      <section className="customer-card" aria-labelledby="order-confirmation-heading">
        <div className="order-card-heading">
          <div>
            <p className="eyebrow">{t('orders.confirmationEyebrow')}</p>
            <h2 id="order-confirmation-heading">{t('orders.confirmationTitle')}</h2>
          </div>
          <span className="status-pill">
            {enumLabel(locale, 'workflowState', workflow.confirmationState)}
          </span>
        </div>
        {canConfirm ? (
          <>
            <form action={confirmationAction} className="order-inline-actions">
              <OrderContext orderId={orderId} storeId={storeId} />
              <button className="action" type="submit">
                {t('orders.requestConfirmation')}
              </button>
            </form>
            <form action={responseAction} className="order-inline-actions">
              <OrderContext orderId={orderId} storeId={storeId} />
              <button className="action" name="response" type="submit" value="CONFIRMED">
                {t('orders.markConfirmed')}
              </button>
              <button className="secondary-action" name="response" type="submit" value="DECLINED">
                {t('orders.markDeclined')}
              </button>
            </form>
            <ActionMessage state={confirmationState} />
            <ActionMessage state={responseState} />
          </>
        ) : (
          <p className="muted">{t('orders.confirmationReadOnly')}</p>
        )}
      </section>

      <section className="customer-card" aria-labelledby="duplicate-heading">
        <div className="order-card-heading">
          <div>
            <p className="eyebrow">{t('orders.duplicatesEyebrow')}</p>
            <h2 id="duplicate-heading">{t('orders.duplicatesTitle')}</h2>
          </div>
          <span className="status-pill">
            {enumLabel(locale, 'workflowState', workflow.duplicateState)}
          </span>
        </div>
        {canUpdate ? (
          <form action={duplicateAction} className="order-inline-actions">
            <OrderContext orderId={orderId} storeId={storeId} />
            <button className="action" type="submit">
              {t('orders.scanDuplicates')}
            </button>
          </form>
        ) : null}
        <ActionMessage state={duplicateState} />
        {workflow.duplicates.length ? (
          <ul className="detail-list">
            {workflow.duplicates.map((candidate) => (
              <li key={candidate.id}>
                <strong>
                  <bdi>{candidate.candidateOrderId}</bdi>
                </strong>
                <span>
                  {t('orders.duplicateScore', {
                    score: formatNumber(locale, candidate.score),
                    reasons: candidate.reasons.join(', '),
                  })}
                </span>
                <small>{enumLabel(locale, 'workflowState', candidate.state)}</small>
                {canUpdate && candidate.state === 'OPEN' ? (
                  <form action={duplicateReviewAction} className="order-inline-actions">
                    <OrderContext orderId={orderId} storeId={storeId} />
                    <input name="candidateId" type="hidden" value={candidate.candidateOrderId} />
                    <button
                      className="secondary-action"
                      name="decision"
                      type="submit"
                      value="DISMISS"
                    >
                      {t('orders.dismiss')}
                    </button>
                    <button
                      className="danger-action"
                      name="decision"
                      type="submit"
                      value="CONFIRM_DUPLICATE"
                    >
                      {t('orders.confirmDuplicate')}
                    </button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{t('orders.noDuplicates')}</p>
        )}
        <ActionMessage state={duplicateReviewState} />
      </section>

      <section className="customer-card" aria-labelledby="modification-heading">
        <div className="order-card-heading">
          <div>
            <p className="eyebrow">{t('orders.modificationEyebrow')}</p>
            <h2 id="modification-heading">{t('orders.modificationTitle')}</h2>
          </div>
          <span className="status-pill">
            {enumLabel(locale, 'workflowState', workflow.modificationState)}
          </span>
        </div>
        {canUpdate ? (
          <form action={modificationAction} className="customer-form">
            <OrderContext orderId={orderId} storeId={storeId} />
            <label>
              {t('orders.customerEmail')}
              <input name="customerEmail" type="email" />
            </label>
            <label>
              {t('orders.customerPhone')}
              <input name="customerPhone" />
            </label>
            <label>
              {t('orders.orderNote')}
              <textarea maxLength={10000} name="note" rows={3} />
            </label>
            <label>
              {t('common.reason')}
              <input maxLength={4000} name="reason" />
            </label>
            <button className="action" type="submit">
              {t('orders.requestModification')}
            </button>
          </form>
        ) : null}
        <ActionMessage state={modificationState} />
        <ChangeRequests
          action={modificationReviewAction}
          canAct={canUpdate}
          kind="MODIFICATION"
          orderId={orderId}
          requests={workflow.changeRequests}
          storeId={storeId}
        />
        <ActionMessage state={modificationReviewState} />
      </section>

      <section className="customer-card" aria-labelledby="cancellation-heading">
        <div className="order-card-heading">
          <div>
            <p className="eyebrow">{t('orders.cancellationEyebrow')}</p>
            <h2 id="cancellation-heading">{t('orders.cancellationTitle')}</h2>
          </div>
          <span className="status-pill">
            {enumLabel(locale, 'workflowState', workflow.cancellationState)}
          </span>
        </div>
        {canCancel ? (
          <form action={cancellationAction} className="customer-form">
            <OrderContext orderId={orderId} storeId={storeId} />
            <label>
              {t('orders.cancellationReason')}
              <textarea maxLength={4000} name="reason" required rows={3} />
            </label>
            <button className="danger-action" type="submit">
              {t('orders.requestCancellation')}
            </button>
          </form>
        ) : null}
        <ActionMessage state={cancellationState} />
        <ChangeRequests
          canAct={canCancel}
          kind="CANCELLATION"
          orderId={orderId}
          requests={workflow.changeRequests}
          storeId={storeId}
        />
      </section>

      <section className="customer-card customer-card-wide" aria-labelledby="provider-sync-heading">
        <div className="order-card-heading">
          <div>
            <p className="eyebrow">{t('orders.providerSyncEyebrow')}</p>
            <h2 id="provider-sync-heading">{t('orders.providerSyncTitle')}</h2>
          </div>
          <span className="status-pill">
            {enumLabel(locale, 'workflowState', workflow.providerSyncState)}
          </span>
        </div>
        <p className="muted">{t('orders.providerSyncNote')}</p>
        {canUpdate || canConfirm || canCancel ? (
          <ApprovalActionForm
            action={queueOrderProviderAction}
            approvalAction="commerce.order.provider_action"
            resourceId={orderId}
            className="customer-form order-provider-form"
            submitLabel={t('orders.queueProviderAction')}
            finishLabel={t('orders.queueProviderActionNow')}
            submitClassName="action"
          >
            <OrderContext orderId={orderId} storeId={storeId} />
            <label>
              {t('orders.connectionId')}
              <input name="connectionId" required />
            </label>
            <label>
              {t('orders.operation')}
              <select defaultValue="CONFIRM" name="operation">
                <option value="CONFIRM">{enumLabel(locale, 'providerOperation', 'CONFIRM')}</option>
                <option value="MODIFY">{enumLabel(locale, 'providerOperation', 'MODIFY')}</option>
                <option value="CANCEL">{enumLabel(locale, 'providerOperation', 'CANCEL')}</option>
              </select>
            </label>
            <label>
              {t('orders.changeRequestIdLabel')}
              <input name="changeRequestId" />
            </label>
          </ApprovalActionForm>
        ) : null}
      </section>
    </div>
  );
}

function OrderContext({ orderId, storeId }: { orderId: string; storeId: string }) {
  return (
    <>
      <input name="orderId" type="hidden" value={orderId} />
      <input name="storeId" type="hidden" value={storeId} />
    </>
  );
}

function ChangeRequests({
  action,
  canAct,
  kind,
  orderId,
  requests,
  storeId,
}: {
  action?: (payload: FormData) => void;
  canAct: boolean;
  kind: 'MODIFICATION' | 'CANCELLATION';
  orderId: string;
  requests: readonly ChangeRequest[];
  storeId: string;
}) {
  const { t } = useTranslations();
  const pending = requests.filter(
    (request) => request.kind === kind && request.state === 'REQUESTED',
  );
  if (!pending.length)
    return (
      <p className="muted">
        {t(
          kind === 'CANCELLATION' ? 'orders.noPendingCancellation' : 'orders.noPendingModification',
        )}
      </p>
    );
  return (
    <ul className="detail-list">
      {pending.map((request) => (
        <li key={request.id}>
          <strong>
            <bdi>{request.id}</bdi>
          </strong>
          <span>{request.reason ?? t('orders.noReasonSupplied')}</span>
          <small>
            <code>{JSON.stringify(request.patch)}</code>
          </small>
          {canAct ? (
            kind === 'CANCELLATION' ? (
              <ApprovalActionForm
                action={reviewOrderCancellation}
                approvalAction="commerce.order.cancellation.review"
                resourceId={request.id}
                className="order-review-form"
                buttons={[
                  {
                    label: t('orders.approve'),
                    finishLabel: t('orders.approveNow'),
                    name: 'decision',
                    value: 'APPROVE',
                    className: 'action',
                  },
                  {
                    label: t('orders.reject'),
                    finishLabel: t('orders.rejectNow'),
                    name: 'decision',
                    value: 'REJECT',
                    className: 'secondary-action',
                  },
                ]}
              >
                <OrderContext orderId={orderId} storeId={storeId} />
                <input name="requestId" type="hidden" value={request.id} />
              </ApprovalActionForm>
            ) : (
              <form action={action} className="order-review-form">
                <OrderContext orderId={orderId} storeId={storeId} />
                <input name="requestId" type="hidden" value={request.id} />
                <div className="order-inline-actions">
                  <button className="action" name="decision" type="submit" value="APPROVE">
                    {t('orders.approve')}
                  </button>
                  <button className="secondary-action" name="decision" type="submit" value="REJECT">
                    {t('orders.reject')}
                  </button>
                </div>
              </form>
            )
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function ActionMessage({ state }: { state: OrderActionState }) {
  const { t } = useTranslations();
  if (state.error)
    return (
      <p className="form-error" role="alert">
        {state.error}
      </p>
    );
  if (state.completed)
    return (
      <p className="merge-success" role="status">
        {t('orders.operationAccepted')}
      </p>
    );
  return null;
}
