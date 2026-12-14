import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, formatMoneyMinor, formatNumber, type Locale } from '../../i18n/locale';
import { translatePlural, type MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { OrderWorkflowControls } from '../order-workflow-controls';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('common.order')} | ${t('shell.brand')}` };
}

export const dynamic = 'force-dynamic';

interface OrderDetail {
  id: string;
  storeId: string;
  customerId: string | null;
  orderNumber: string;
  status: string;
  financialStatus: string;
  fulfillmentStatus: string;
  currency: string;
  totalMinor: string;
  source: string;
  placedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lines: readonly {
    id: string;
    sku: string | null;
    title: string;
    quantity: number;
    unitPriceMinor: string;
    totalMinor: string;
  }[];
  payments: readonly {
    id: string;
    kind: string;
    status: string;
    amountMinor: string;
    currency: string;
  }[];
  fulfillments: readonly {
    id: string;
    status: string;
    fulfilledAt: string | null;
  }[];
}

interface WorkflowDetail {
  confirmationState: string;
  duplicateState: string;
  modificationState: string;
  cancellationState: string;
  providerSyncState: string;
  confirmationAttempts: number;
  duplicates: readonly {
    id: string;
    candidateOrderId: string;
    score: number;
    reasons: readonly string[];
    state: string;
  }[];
  changeRequests: readonly {
    id: string;
    kind: string;
    state: string;
    patch: Record<string, unknown>;
    reason: string | null;
  }[];
  providerActions: readonly {
    providerActionId: string;
    operation: string;
    state: string;
    createdAt: string;
    completedAt: string | null;
  }[];
}

interface SessionAccess {
  permissions: string[];
}

export default async function OrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { locale, t } = await getTranslations();
  const { orderId } = await params;
  const [result, access] = await Promise.all([loadOrder(orderId), loadAccess()]);
  if (result.kind === 'error')
    return (
      <main className="customers-page">
        <Link className="back-link" href="/orders">
          {t('orders.back')}
        </Link>
        <section className="state-panel customer-state">
          <h1>{t('orders.detailUnavailableTitle')}</h1>
          <p>{t(result.detail)}</p>
        </section>
      </main>
    );

  const { order, workflow } = result;
  const permissions = access.kind === 'success' ? access.access.permissions : [];
  return (
    <main className="customers-page">
      <Link className="back-link" href="/orders">
        {t('orders.back')}
      </Link>
      <header className="customer-profile-header order-profile-header">
        <div>
          <p className="eyebrow">{t('orders.eyebrowNumber', { number: order.orderNumber })}</p>
          <h1>
            <bdi>{order.orderNumber}</bdi>
          </h1>
          <p>
            <bdi>{order.source}</bdi> · <bdi>{order.id}</bdi>
          </p>
        </div>
        <div className="order-status-stack" aria-label={t('orders.stateLabel')}>
          <span className="status-pill">{enumLabel(locale, 'orderStatus', order.status)}</span>
          <span>{enumLabel(locale, 'financialStatus', order.financialStatus)}</span>
          <span>{enumLabel(locale, 'fulfillmentStatus', order.fulfillmentStatus)}</span>
        </div>
      </header>

      <section className="order-summary-strip" aria-label={t('orders.summaryLabel')}>
        <SummaryMetric
          label={t('orders.metric.total')}
          value={formatMoney(locale, order.totalMinor, order.currency)}
        />
        <SummaryMetric label={t('orders.metric.store')} value={order.storeId} />
        <SummaryMetric
          label={t('orders.metric.customer')}
          value={order.customerId ?? t('orders.guestUnmapped')}
        />
        <SummaryMetric
          label={t('orders.metric.updated')}
          value={formatDateTime(locale, order.updatedAt)}
        />
      </section>

      <div className="order-detail-grid">
        <section className="customer-card customer-card-wide">
          <div className="order-card-heading">
            <div>
              <p className="eyebrow">{t('orders.linesEyebrow')}</p>
              <h2>{t('orders.linesTitle')}</h2>
            </div>
            <span className="status-pill">
              {translatePlural(locale, 'orders.linesCount', order.lines.length)}
            </span>
          </div>
          <div
            className="order-table order-lines-table"
            role="table"
            aria-label={t('orders.linesLabel')}
          >
            <div className="order-table-row order-table-head" role="row">
              <span role="columnheader">{t('orders.column.item')}</span>
              <span role="columnheader">{t('orders.column.sku')}</span>
              <span role="columnheader">{t('orders.column.qty')}</span>
              <span role="columnheader">{t('orders.column.unit')}</span>
              <span role="columnheader">{t('orders.column.total')}</span>
            </div>
            {order.lines.map((line) => (
              <div className="order-table-row" key={line.id} role="row">
                <span>
                  <bdi>{line.title}</bdi>
                </span>
                <span>{line.sku ? <bdi>{line.sku}</bdi> : '—'}</span>
                <span>{formatNumber(locale, line.quantity)}</span>
                <span>{formatMoney(locale, line.unitPriceMinor, order.currency)}</span>
                <span>{formatMoney(locale, line.totalMinor, order.currency)}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="customer-card">
          <p className="eyebrow">{t('orders.paymentsEyebrow')}</p>
          <h2>{t('orders.paymentsTitle')}</h2>
          {order.payments.length ? (
            <ul className="detail-list">
              {order.payments.map((payment) => (
                <li key={payment.id}>
                  <strong>{enumLabel(locale, 'paymentKind', payment.kind)}</strong>
                  <span>{formatMoney(locale, payment.amountMinor, payment.currency)}</span>
                  <small>{enumLabel(locale, 'financialStatus', payment.status)}</small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('orders.noPayments')}</p>
          )}
        </section>

        <section className="customer-card">
          <p className="eyebrow">{t('orders.fulfillmentEyebrow')}</p>
          <h2>{t('orders.fulfillmentTitle')}</h2>
          {order.fulfillments.length ? (
            <ul className="detail-list">
              {order.fulfillments.map((fulfillment) => (
                <li key={fulfillment.id}>
                  <strong>{enumLabel(locale, 'fulfillmentStatus', fulfillment.status)}</strong>
                  <span>
                    <bdi>{fulfillment.id}</bdi>
                  </span>
                  <small>
                    {fulfillment.fulfilledAt
                      ? formatDateTime(locale, fulfillment.fulfilledAt)
                      : t('orders.notFulfilled')}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('orders.noFulfillments')}</p>
          )}
        </section>
      </div>

      {workflow ? (
        <>
          <section className="order-workflow-overview" aria-label={t('orders.workflowLabel')}>
            <SummaryMetric
              label={t('orders.workflow.confirmation')}
              value={enumLabel(locale, 'workflowState', workflow.confirmationState)}
            />
            <SummaryMetric
              label={t('orders.workflow.duplicates')}
              value={enumLabel(locale, 'workflowState', workflow.duplicateState)}
            />
            <SummaryMetric
              label={t('orders.workflow.modification')}
              value={enumLabel(locale, 'workflowState', workflow.modificationState)}
            />
            <SummaryMetric
              label={t('orders.workflow.cancellation')}
              value={enumLabel(locale, 'workflowState', workflow.cancellationState)}
            />
            <SummaryMetric
              label={t('orders.workflow.providerSync')}
              value={enumLabel(locale, 'workflowState', workflow.providerSyncState)}
            />
          </section>
          <OrderWorkflowControls
            orderId={order.id}
            permissions={permissions}
            storeId={order.storeId}
            workflow={workflow}
          />
          {workflow.providerActions.length ? (
            <section className="customer-card customer-card-wide">
              <p className="eyebrow">{t('orders.providerEyebrow')}</p>
              <h2>{t('orders.providerTitle')}</h2>
              <ul className="detail-list">
                {workflow.providerActions.map((action) => (
                  <li key={action.providerActionId}>
                    <strong>{enumLabel(locale, 'providerOperation', action.operation)}</strong>
                    <span>
                      <bdi>{action.providerActionId}</bdi>
                    </span>
                    <small>
                      {enumLabel(locale, 'workflowState', action.state)} ·{' '}
                      {formatDateTime(locale, action.createdAt)}
                    </small>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('orders.workflowUnavailableTitle')}</h2>
          <p>{t('orders.workflowUnavailableDescription')}</p>
        </section>
      )}
    </main>
  );
}

function SummaryMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="order-summary-metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
}

async function loadOrder(
  orderId: string,
): Promise<
  | { kind: 'success'; order: OrderDetail; workflow: WorkflowDetail | null }
  | { kind: 'error'; detail: MessageKey }
> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error', detail: 'common.signInFirst' };
  try {
    const response = await fetch(new URL(`/v1/commerce/orders/${orderId}`, session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (response.status === 404) return { kind: 'error', detail: 'orders.error.notFound' };
    if (!response.ok) return { kind: 'error', detail: 'orders.error.requestFailed' };
    const payload = (await response.json()) as {
      order: OrderDetail;
      workflow: WorkflowDetail | null;
    };
    return { kind: 'success', ...payload };
  } catch {
    return { kind: 'error', detail: 'orders.error.apiUnavailable' };
  }
}

async function loadAccess(): Promise<
  { kind: 'success'; access: SessionAccess } | { kind: 'error' }
> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/session', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    return response.ok
      ? { kind: 'success', access: (await response.json()) as SessionAccess }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function sessionHeaders(): Promise<
  { baseUrl: string; headers: Record<string, string> } | undefined
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return undefined;
  return {
    baseUrl,
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  };
}

function formatMoney(locale: Locale, minor: string, currency: string): string {
  const value = Number(minor);
  if (!Number.isSafeInteger(value)) return `${minor} ${currency}`;
  return formatMoneyMinor(locale, value, currency);
}
