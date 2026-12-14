import type { Metadata } from 'next';
import { enumLabel } from '../../i18n/enums';
import { formatMoneyMinor, type Locale } from '../../i18n/locale';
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
import { createReturnRequest } from '../actions';
import { platformRequest } from '../platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('returns.newTitle')} | ${t('shell.brand')}` };
}

const MESSAGE_KEYS: Record<string, MessageKey> = {
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};
export const dynamic = 'force-dynamic';

interface OrderList {
  items: readonly {
    id: string;
    storeId: string;
    orderNumber: string;
    status: string;
    financialStatus: string;
    fulfillmentStatus: string;
    currency: string;
    totalMinor: string;
  }[];
}

interface OrderDetailResponse {
  order: {
    id: string;
    storeId: string;
    orderNumber: string;
    status: string;
    financialStatus: string;
    fulfillmentStatus: string;
    currency: string;
    totalMinor: string;
    lines: readonly {
      id: string;
      variantId: string | null;
      sku: string | null;
      title: string;
      quantity: number;
      unitPriceMinor: string;
      totalMinor: string;
    }[];
  };
}

interface PageProps {
  searchParams: Promise<{ orderId?: string; message?: string }>;
}

export default async function NewReturnPage({ searchParams }: PageProps) {
  const { orderId, message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const orders = await platformRequest<OrderList>('/v1/commerce/orders?limit=100');
  if (orders.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState title={t('returns.ordersUnavailableTitle')} description={t(failure(orders))} />
      </PageShell>
    );
  }
  const eligibleOrders = orders.data.items.filter((order) =>
    ['CONFIRMED', 'CLOSED'].includes(order.status),
  );
  const selected = orderId
    ? await platformRequest<OrderDetailResponse>(
        `/v1/commerce/orders/${encodeURIComponent(orderId)}`,
      )
    : undefined;

  return (
    <PageShell aria-labelledby="new-return-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('returns.newEyebrow')}
          title={<span id="new-return-title">{t('returns.newHeading')}</span>}
          description={t('returns.newIntro')}
          actions={
            <a className="ds-button ds-button--secondary" href="/returns">
              {t('returns.backToReturns')}
            </a>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('returns.step1Eyebrow')}</p>
                <h2>{t('returns.selectOrderHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('returns.confirmedClosedOnly')}</StatusBadge>
            </div>
            {eligibleOrders.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table">
                  <thead>
                    <tr>
                      <th>{t('common.order')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('returns.column.financial')}</th>
                      <th>{t('returns.column.fulfillment')}</th>
                      <th>{t('returns.column.total')}</th>
                      <th>{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {eligibleOrders.map((order) => (
                      <tr key={order.id}>
                        <td data-label={t('common.order')}>
                          <bdi>{order.orderNumber}</bdi>
                        </td>
                        <td data-label={t('common.status')}>
                          <StatusBadge tone="success">
                            {enumLabel(locale, 'orderStatus', order.status)}
                          </StatusBadge>
                        </td>
                        <td data-label={t('returns.column.financial')}>
                          {enumLabel(locale, 'financialStatus', order.financialStatus)}
                        </td>
                        <td data-label={t('returns.column.fulfillment')}>
                          {enumLabel(locale, 'fulfillmentStatus', order.fulfillmentStatus)}
                        </td>
                        <td data-label={t('returns.column.total')}>
                          {money(locale, order.totalMinor, order.currency)}
                        </td>
                        <td data-label={t('common.action')}>
                          <a
                            className="ds-button ds-button--secondary"
                            href={`/returns/new?orderId=${encodeURIComponent(order.id)}`}
                          >
                            {t('common.select')}
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('returns.noEligibleTitle')}
                description={t('returns.noEligibleDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        {selected ? <SelectedOrder result={selected} locale={locale} t={t} /> : null}
      </Stack>
    </PageShell>
  );
}

function SelectedOrder({
  result,
  locale,
  t,
}: {
  result: Awaited<ReturnType<typeof platformRequest<OrderDetailResponse>>>;
  locale: Locale;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}) {
  if (result.kind !== 'success') {
    return (
      <SurfaceCard>
        <EmptyState title={t('returns.orderLoadFailedTitle')} description={t(failure(result))} />
      </SurfaceCard>
    );
  }
  const order = result.data.order;
  return (
    <SurfaceCard>
      <Stack>
        <div className="identity-section-heading">
          <div>
            <p className="ds-eyebrow">{t('returns.step2Eyebrow')}</p>
            <h2>
              <bdi>{order.orderNumber}</bdi>
            </h2>
          </div>
          <StatusBadge tone="success">{enumLabel(locale, 'orderStatus', order.status)}</StatusBadge>
        </div>
        <form action={createReturnRequest} className="identity-form">
          <input type="hidden" name="storeId" value={order.storeId} />
          <input type="hidden" name="orderId" value={order.id} />
          <div className="identity-form-grid">
            <div className="identity-field">
              <label htmlFor="return-kind">{t('returns.resolutionType')}</label>
              <select id="return-kind" name="kind" defaultValue="RETURN" required>
                <option value="RETURN">{t('returns.returnRefund')}</option>
                <option value="EXCHANGE">{t('returns.exchange')}</option>
              </select>
            </div>
            <div className="identity-field">
              <label htmlFor="return-line">{t('returns.orderLine')}</label>
              <select id="return-line" name="orderLineId" required defaultValue="">
                <option value="" disabled>
                  {t('returns.selectItem')}
                </option>
                {order.lines.map((line) => (
                  <option key={line.id} value={line.id}>
                    {t('returns.lineOption', {
                      title: line.title,
                      quantity: line.quantity,
                      amount: money(locale, line.totalMinor, order.currency),
                    })}
                  </option>
                ))}
              </select>
            </div>
            <div className="identity-field">
              <label htmlFor="return-quantity">{t('returns.quantity')}</label>
              <input
                id="return-quantity"
                name="quantity"
                type="number"
                min="1"
                defaultValue="1"
                required
              />
            </div>
            <div className="identity-field">
              <label htmlFor="return-reason">{t('returns.reasonCode')}</label>
              <input
                id="return-reason"
                name="reasonCode"
                required
                defaultValue="CUSTOMER_REQUEST"
                pattern="[A-Za-z][A-Za-z0-9_]{1,63}"
              />
            </div>
            <div className="identity-field">
              <label htmlFor="exchange-variant">{t('returns.replacementVariantId')}</label>
              <input
                id="exchange-variant"
                name="exchangeVariantId"
                placeholder={t('returns.replacementVariantPlaceholder')}
              />
            </div>
          </div>
          <div className="identity-field">
            <label htmlFor="return-note">{t('returns.customerNote')}</label>
            <textarea id="return-note" name="customerNote" rows={3} maxLength={4000} />
          </div>
          <div className="identity-callout">{t('returns.newCallout')}</div>
          <button className="ds-button ds-button--primary" type="submit">
            {t('returns.createRequest')}
          </button>
        </form>
      </Stack>
    </SurfaceCard>
  );
}

function failure(result: { kind: string }): MessageKey {
  if (result.kind === 'authentication_required') return 'common.message.signIn';
  if (result.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'common.message.failed';
}

function money(locale: Locale, minor: string, currency: string) {
  const amount = Number(minor);
  return Number.isFinite(amount) && currency ? formatMoneyMinor(locale, amount, currency) : minor;
}
