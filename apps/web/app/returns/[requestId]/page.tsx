import type { Metadata } from 'next';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, formatMoneyMinor, formatNumber, type Locale } from '../../i18n/locale';
import type { MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../../ui-primitives';
import { ApprovalActionForm } from '../../approval-action-form';
import {
  createExchange,
  fulfillExchange,
  inspectReturnLine,
  issueRefund,
  reconcileRefund,
  resolveReturnRequest,
  reviewReturnRequest,
} from '../actions';
import { platformRequest } from '../platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('returns.detailTitle')} | ${t('shell.brand')}` };
}

const MESSAGE_KEYS: Record<string, MessageKey> = {
  created: 'returns.done.created',
  refund_reconciled: 'returns.done.refundReconciled',
  exchange_linked: 'returns.done.exchangeLinked',
  resolved: 'returns.done.resolved',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};

type Translator = (key: MessageKey, params?: Record<string, string | number>) => string;
export const dynamic = 'force-dynamic';

interface ReturnDetail {
  id: string;
  storeId: string;
  orderId: string;
  customerId: string | null;
  kind: 'RETURN' | 'EXCHANGE';
  status: string;
  reasonCode: string;
  customerNote: string | null;
  internalNote: string | null;
  requestedAt: string;
  updatedAt: string;
  lines: readonly {
    id: string;
    orderLineId: string;
    requestedQuantity: number;
    receivedQuantity: number;
    acceptedQuantity: number;
    inspectionStatus: string;
    conditionCode: string | null;
    restockDisposition: string;
    eligibleRefundMinor: number;
    exchangeVariantId: string | null;
  }[];
  refunds: readonly {
    id: string;
    amountMinor: number;
    currency: string;
    status: string;
    providerActionId: string | null;
    providerReference: string | null;
  }[];
  exchanges: readonly {
    id: string;
    status: string;
    priceAdjustmentMinor: number;
    currency: string;
    replacementOrderId: string | null;
  }[];
  timeline: readonly { eventType: string; data: Record<string, unknown>; occurredAt: string }[];
}

interface OrderDetailResponse {
  order: {
    id: string;
    orderNumber: string;
    currency: string;
    totalMinor: string;
    financialStatus: string;
    fulfillmentStatus: string;
    payments: readonly {
      id: string;
      kind: string;
      status: string;
      amountMinor: string;
      currency: string;
    }[];
  };
}

interface IntegrationConnection {
  id: string;
  connectorKey: string;
  displayName: string;
  status: string;
}

interface PageProps {
  params: Promise<{ requestId: string }>;
  searchParams: Promise<{ message?: string }>;
}

export default async function ReturnDetailPage({ params, searchParams }: PageProps) {
  const { requestId } = await params;
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const detail = await platformRequest<ReturnDetail>(
    `/v1/returns/${encodeURIComponent(requestId)}`,
  );
  if (detail.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState title={t('returns.detailUnavailableTitle')} description={t(failure(detail))} />
      </PageShell>
    );
  }
  const [order, connections] = await Promise.all([
    platformRequest<OrderDetailResponse>(
      `/v1/commerce/orders/${encodeURIComponent(detail.data.orderId)}`,
    ),
    platformRequest<IntegrationConnection[]>('/v1/integrations/connections'),
  ]);
  const request = detail.data;

  return (
    <PageShell aria-labelledby="return-detail-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={`${enumLabel(locale, 'returnKind', request.kind)} · ${request.reasonCode}`}
          title={<span id="return-detail-title">{t('returns.detailTitle')}</span>}
          description={t('returns.detailIntro', {
            requestId: shortId(request.id),
            orderId: shortId(request.orderId),
          })}
          actions={
            <a className="ds-button ds-button--secondary" href="/returns">
              {t('returns.backToQueue')}
            </a>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <SurfaceCard>
          <div className="identity-card-heading">
            <div>
              <p className="ds-eyebrow">{t('returns.stateEyebrow')}</p>
              <h2>{enumLabel(locale, 'returnKind', request.kind)}</h2>
              <p className="identity-muted">
                {t('returns.requestedOn', { date: formatDateTime(locale, request.requestedAt) })}
              </p>
            </div>
            <StatusBadge tone={statusTone(request.status)}>
              {enumLabel(locale, 'returnStatus', request.status)}
            </StatusBadge>
          </div>
          <p>
            {request.customerNote ? <bdi>{request.customerNote}</bdi> : t('returns.noCustomerNote')}
          </p>
          {request.internalNote ? (
            <p className="identity-muted">
              {t('returns.internalNoteShown', { note: request.internalNote })}
            </p>
          ) : null}
        </SurfaceCard>

        {request.status === 'REQUESTED' ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{t('returns.reviewEyebrow')}</p>
                  <h2>{t('returns.reviewHeading')}</h2>
                </div>
                <StatusBadge tone="warning">{t('common.highRisk')}</StatusBadge>
              </div>
              <ApprovalActionForm
                action={reviewReturnRequest}
                approvalAction="returns.request.review"
                resourceId={request.id}
                className="identity-form"
                submitLabel={t('returns.recordReview')}
                finishLabel={t('returns.recordReviewNow')}
              >
                <input type="hidden" name="requestId" value={request.id} />
                <div className="identity-form-grid">
                  <div className="identity-field">
                    <label htmlFor="return-decision">{t('returns.decision')}</label>
                    <select id="return-decision" name="decision" defaultValue="APPROVE">
                      <option value="APPROVE">{t('returns.approve')}</option>
                      <option value="REJECT">{t('returns.reject')}</option>
                    </select>
                  </div>
                </div>
                <div className="identity-field">
                  <label htmlFor="review-note">{t('returns.internalNote')}</label>
                  <textarea id="review-note" name="internalNote" rows={3} />
                </div>
              </ApprovalActionForm>
            </Stack>
          </SurfaceCard>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('returns.inspectionEyebrow')}</p>
                <h2>{t('returns.linesHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('returns.quantityGuarded')}</StatusBadge>
            </div>
            <div className="identity-member-grid">
              {request.lines.map((line) => (
                <article className="identity-member-card" key={line.id}>
                  <div className="identity-card-heading">
                    <div>
                      <h3>{t('common.line', { id: shortId(line.orderLineId) })}</h3>
                      <p className="identity-muted">
                        {t('returns.lineQuantities', {
                          requested: formatNumber(locale, line.requestedQuantity),
                          accepted: formatNumber(locale, line.acceptedQuantity),
                        })}
                      </p>
                    </div>
                    <StatusBadge tone={statusTone(line.inspectionStatus)}>
                      {enumLabel(locale, 'inspectionStatus', line.inspectionStatus)}
                    </StatusBadge>
                  </div>
                  <p>
                    {t('returns.eligibleValue', {
                      amount: money(
                        locale,
                        line.eligibleRefundMinor,
                        order.kind === 'success' ? order.data.order.currency : '',
                      ),
                    })}
                  </p>
                  {['APPROVED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING'].includes(request.status) ? (
                    <ApprovalActionForm
                      action={inspectReturnLine}
                      approvalAction="returns.request.inspect"
                      resourceId={line.id}
                      className="identity-form identity-form--compact"
                      submitLabel={t('returns.saveInspection')}
                      finishLabel={t('returns.saveInspectionNow')}
                      submitClassName="ds-button ds-button--secondary"
                    >
                      <input type="hidden" name="requestId" value={request.id} />
                      <input type="hidden" name="lineId" value={line.id} />
                      <div className="identity-form-grid">
                        <label className="identity-field">
                          {t('returns.receivedQuantity')}
                          <input
                            name="receivedQuantity"
                            type="number"
                            min="0"
                            max={line.requestedQuantity}
                            defaultValue={line.receivedQuantity || line.requestedQuantity}
                          />
                        </label>
                        <label className="identity-field">
                          {t('returns.acceptedQuantity')}
                          <input
                            name="acceptedQuantity"
                            type="number"
                            min="0"
                            max={line.requestedQuantity}
                            defaultValue={line.acceptedQuantity || line.requestedQuantity}
                          />
                        </label>
                        <label className="identity-field">
                          {t('returns.inspectionStatus')}
                          <select
                            name="inspectionStatus"
                            defaultValue={
                              line.inspectionStatus === 'PENDING'
                                ? 'ACCEPTED'
                                : line.inspectionStatus
                            }
                          >
                            <option value="ACCEPTED">
                              {enumLabel(locale, 'inspectionStatus', 'ACCEPTED')}
                            </option>
                            <option value="PARTIAL">
                              {enumLabel(locale, 'inspectionStatus', 'PARTIAL')}
                            </option>
                            <option value="REJECTED">
                              {enumLabel(locale, 'inspectionStatus', 'REJECTED')}
                            </option>
                            <option value="PENDING">
                              {enumLabel(locale, 'inspectionStatus', 'PENDING')}
                            </option>
                          </select>
                        </label>
                        <label className="identity-field">
                          {t('returns.restockDisposition')}
                          <select
                            name="restockDisposition"
                            defaultValue={
                              line.restockDisposition === 'PENDING'
                                ? 'RESTOCK'
                                : line.restockDisposition
                            }
                          >
                            <option value="RESTOCK">
                              {enumLabel(locale, 'restockDisposition', 'RESTOCK')}
                            </option>
                            <option value="QUARANTINE">
                              {enumLabel(locale, 'restockDisposition', 'QUARANTINE')}
                            </option>
                            <option value="DISCARD">
                              {enumLabel(locale, 'restockDisposition', 'DISCARD')}
                            </option>
                            <option value="RETURN_TO_VENDOR">
                              {enumLabel(locale, 'restockDisposition', 'RETURN_TO_VENDOR')}
                            </option>
                            <option value="PENDING">
                              {enumLabel(locale, 'restockDisposition', 'PENDING')}
                            </option>
                          </select>
                        </label>
                        <label className="identity-field">
                          {t('returns.conditionCode')}
                          <input
                            name="conditionCode"
                            defaultValue={line.conditionCode ?? ''}
                            placeholder={t('returns.conditionPlaceholder')}
                          />
                        </label>
                      </div>
                    </ApprovalActionForm>
                  ) : null}
                </article>
              ))}
            </div>
          </Stack>
        </SurfaceCard>

        {request.kind === 'RETURN' &&
        ['APPROVED', 'RECEIVED', 'INSPECTING'].includes(request.status) ? (
          <RefundPanel
            request={request}
            order={order}
            connections={connections}
            locale={locale}
            t={t}
          />
        ) : null}

        {request.kind === 'EXCHANGE' &&
        ['APPROVED', 'RECEIVED', 'INSPECTING'].includes(request.status) ? (
          <ExchangePanel request={request} order={order} locale={locale} t={t} />
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('returns.resolutionEyebrow')}</p>
                <h2>{t('returns.closeHeading')}</h2>
              </div>
            </div>
            <p className="identity-muted">{t('returns.resolutionNote')}</p>
            {!['RESOLVED', 'REJECTED', 'CANCELLED'].includes(request.status) ? (
              <form action={resolveReturnRequest}>
                <input type="hidden" name="requestId" value={request.id} />
                <button className="ds-button ds-button--primary" type="submit">
                  {t('returns.resolve')}
                </button>
              </form>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('returns.auditEyebrow')}</p>
                <h2>{t('returns.timelineHeading')}</h2>
              </div>
            </div>
            {request.timeline.length ? (
              <ol className="detail-list">
                {[...request.timeline].reverse().map((event, index) => (
                  <li key={`${event.eventType}-${event.occurredAt}-${String(index)}`}>
                    <strong>
                      <code>{event.eventType}</code>
                    </strong>
                    <span>{formatDateTime(locale, event.occurredAt)}</span>
                    <small>{JSON.stringify(event.data)}</small>
                  </li>
                ))}
              </ol>
            ) : (
              <EmptyState title={t('returns.noTimelineTitle')} />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function RefundPanel({
  request,
  order,
  connections,
  locale,
  t,
}: {
  request: ReturnDetail;
  order: Awaited<ReturnType<typeof platformRequest<OrderDetailResponse>>>;
  connections: Awaited<ReturnType<typeof platformRequest<IntegrationConnection[]>>>;
  locale: Locale;
  t: Translator;
}) {
  const capturedPayments =
    order.kind === 'success'
      ? order.data.order.payments.filter(
          (payment) =>
            ['CAPTURE', 'SALE'].includes(payment.kind) &&
            ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(payment.status),
        )
      : [];
  const activeConnections =
    connections.kind === 'success'
      ? connections.data.filter((connection) =>
          ['CONNECTED', 'DEGRADED'].includes(connection.status),
        )
      : [];
  return (
    <SurfaceCard>
      <Stack>
        <div className="identity-section-heading">
          <div>
            <p className="ds-eyebrow">{t('returns.refundEyebrow')}</p>
            <h2>{t('returns.refundHeading')}</h2>
          </div>
          <StatusBadge tone="danger">{t('returns.criticalApproval')}</StatusBadge>
        </div>
        <ApprovalActionForm
          action={issueRefund}
          approvalAction="commerce.refund.issue"
          resourceId={request.id}
          className="identity-form"
          submitLabel={t('returns.queueRefund')}
          finishLabel={t('returns.queueRefundNow')}
          submitClassName="ds-button ds-button--danger"
        >
          <input type="hidden" name="requestId" value={request.id} />
          <div className="identity-form-grid">
            <label className="identity-field">
              {t('returns.sourcePayment')}
              <select name="sourcePaymentId" required defaultValue="">
                <option value="" disabled>
                  {t('returns.selectPayment')}
                </option>
                {capturedPayments.map((payment) => (
                  <option key={payment.id} value={payment.id}>
                    {enumLabel(locale, 'paymentKind', payment.kind)} ·{' '}
                    {money(locale, Number(payment.amountMinor), payment.currency)}
                  </option>
                ))}
              </select>
            </label>
            <label className="identity-field">
              {t('returns.providerConnection')}
              <select name="connectionId" required defaultValue="">
                <option value="" disabled>
                  {t('returns.selectConnection')}
                </option>
                {activeConnections.map((connection) => (
                  <option key={connection.id} value={connection.id}>
                    <bdi>{connection.displayName}</bdi> · {connection.connectorKey}
                  </option>
                ))}
              </select>
            </label>
            <label className="identity-field">
              {t('common.amountMinor')}
              <input name="amountMinor" type="number" min="1" required />
            </label>
            <label className="identity-field">
              {t('common.currency')}
              <input
                name="currency"
                defaultValue={order.kind === 'success' ? order.data.order.currency : ''}
                required
              />
            </label>
          </div>
          <label className="identity-field">
            {t('common.reason')}
            <input name="reason" required defaultValue={t('returns.refundReasonDefault')} />
          </label>
        </ApprovalActionForm>
        {request.refunds.length ? (
          <div className="identity-table-wrap">
            <table className="identity-table">
              <thead>
                <tr>
                  <th>{t('returns.column.refund')}</th>
                  <th>{t('common.status')}</th>
                  <th>{t('returns.column.amount')}</th>
                  <th>{t('returns.column.provider')}</th>
                  <th>{t('common.action')}</th>
                </tr>
              </thead>
              <tbody>
                {request.refunds.map((refund) => (
                  <tr key={refund.id}>
                    <td data-label={t('returns.column.refund')}>
                      <code>{shortId(refund.id)}</code>
                    </td>
                    <td data-label={t('common.status')}>
                      <StatusBadge tone={statusTone(refund.status)}>
                        {enumLabel(locale, 'refundStatus', refund.status)}
                      </StatusBadge>
                    </td>
                    <td data-label={t('returns.column.amount')}>
                      {money(locale, refund.amountMinor, refund.currency)}
                    </td>
                    <td data-label={t('returns.column.provider')}>
                      {refund.providerReference ?? shortId(refund.providerActionId ?? '')}
                    </td>
                    <td data-label={t('common.action')}>
                      {!['SUCCEEDED', 'CANCELLED'].includes(refund.status) ? (
                        <form action={reconcileRefund}>
                          <input type="hidden" name="requestId" value={request.id} />
                          <input type="hidden" name="refundId" value={refund.id} />
                          <button className="ds-button ds-button--secondary" type="submit">
                            {t('returns.reconcile')}
                          </button>
                        </form>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Stack>
    </SurfaceCard>
  );
}

function ExchangePanel({
  request,
  order,
  locale,
  t,
}: {
  request: ReturnDetail;
  order: Awaited<ReturnType<typeof platformRequest<OrderDetailResponse>>>;
  locale: Locale;
  t: Translator;
}) {
  const currency = order.kind === 'success' ? order.data.order.currency : '';
  const exchange = request.exchanges[0];
  return (
    <SurfaceCard>
      <Stack>
        <div className="identity-section-heading">
          <div>
            <p className="ds-eyebrow">{t('returns.exchangeEyebrow')}</p>
            <h2>{t('returns.replacementHeading')}</h2>
          </div>
          <StatusBadge tone="warning">{t('returns.highRiskApproval')}</StatusBadge>
        </div>
        {!exchange ? (
          <ApprovalActionForm
            action={createExchange}
            approvalAction="returns.exchange.create"
            resourceId={request.id}
            className="identity-form"
            submitLabel={t('returns.approveExchange')}
            finishLabel={t('returns.approveExchangeNow')}
          >
            <input type="hidden" name="requestId" value={request.id} />
            <div className="identity-form-grid">
              <label className="identity-field">
                {t('returns.priceAdjustmentMinor')}
                <input name="priceAdjustmentMinor" type="number" defaultValue="0" required />
              </label>
              <label className="identity-field">
                {t('common.currency')}
                <input name="currency" defaultValue={currency} required />
              </label>
            </div>
          </ApprovalActionForm>
        ) : (
          <>
            <p>
              <StatusBadge tone={statusTone(exchange.status)}>
                {enumLabel(locale, 'exchangeStatus', exchange.status)}
              </StatusBadge>{' '}
              ·{' '}
              {t('returns.adjustment', {
                amount: money(locale, exchange.priceAdjustmentMinor, exchange.currency),
              })}
            </p>
            {exchange.status === 'APPROVED' ? (
              <form action={fulfillExchange} className="identity-form identity-form--inline">
                <input type="hidden" name="requestId" value={request.id} />
                <input type="hidden" name="exchangeId" value={exchange.id} />
                <label className="identity-field">
                  {t('returns.replacementOrderId')}
                  <input name="replacementOrderId" required />
                </label>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('returns.linkReplacement')}
                </button>
              </form>
            ) : null}
          </>
        )}
      </Stack>
    </SurfaceCard>
  );
}

function failure(result: { kind: string }): MessageKey {
  if (result.kind === 'authentication_required') return 'common.message.signIn';
  if (result.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'common.message.failed';
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['RESOLVED', 'SUCCEEDED', 'FULFILLED', 'ACCEPTED'].includes(status)) return 'success';
  if (['REJECTED', 'CANCELLED', 'FAILED'].includes(status)) return 'danger';
  if (
    [
      'REQUESTED',
      'APPROVED',
      'IN_TRANSIT',
      'RECEIVED',
      'INSPECTING',
      'QUEUED',
      'PROCESSING',
      'PARTIAL',
    ].includes(status)
  )
    return 'warning';
  return 'neutral';
}

function shortId(value: string) {
  return value ? `${value.slice(0, 8)}…` : '—';
}
function money(locale: Locale, minor: number | string, currency: string) {
  const amount = Number(minor);
  return Number.isFinite(amount) && currency
    ? formatMoneyMinor(locale, amount, currency)
    : String(minor);
}
