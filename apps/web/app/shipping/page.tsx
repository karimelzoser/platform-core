import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatNumber, type Locale } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('shipping.title')} | ${t('shell.brand')}` };
}

export const dynamic = 'force-dynamic';

interface ShipmentItem {
  id: string;
  storeId: string;
  orderId: string;
  fulfillmentId: string;
  status: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  estimatedDeliveryAt: string | null;
  providerSyncState: string;
  updatedAt: string;
}

interface OrderItem {
  id: string;
  orderNumber: string;
}

export default async function ShippingPage() {
  const { locale, t } = await getTranslations();
  const [shipments, orders] = await Promise.all([loadShipments(), loadOrders()]);
  const orderNumbers = new Map(
    orders.kind === 'success'
      ? orders.items.map((order) => [order.id, order.orderNumber] as const)
      : [],
  );
  const items = shipments.kind === 'success' ? shipments.items : [];
  const exceptions = items.filter((item) => item.status === 'EXCEPTION').length;
  const syncPending = items.filter((item) => item.providerSyncState !== 'IN_SYNC').length;
  const active = items.filter(
    (item) => !['DELIVERED', 'RETURNED', 'CANCELLED'].includes(item.status),
  ).length;

  return (
    <main className="customers-page">
      <header className="customer-profile-header shipping-routing-header">
        <div>
          <p className="eyebrow">{t('shipping.eyebrow')}</p>
          <h1>{t('shipping.heading')}</h1>
          <p>{t('shipping.description')}</p>
        </div>
        <Link className="shipping-routing-back" href="/shipping/routing">
          {t('shipping.routingLink')}
        </Link>
      </header>

      {shipments.kind === 'success' ? (
        <section className="shipping-summary-strip" aria-label={t('shipping.summaryLabel')}>
          <SummaryMetric
            label={t('shipping.metric.shipments')}
            value={formatNumber(locale, items.length)}
          />
          <SummaryMetric label={t('shipping.metric.active')} value={formatNumber(locale, active)} />
          <SummaryMetric
            label={t('shipping.metric.exceptions')}
            value={formatNumber(locale, exceptions)}
          />
          <SummaryMetric
            label={t('shipping.metric.syncAttention')}
            value={formatNumber(locale, syncPending)}
          />
        </section>
      ) : null}

      {shipments.kind === 'success' ? (
        items.length ? (
          <section className="customer-card customer-card-wide order-list-card">
            <div className="order-table" role="table" aria-label={t('shipping.listLabel')}>
              <div className="order-table-row order-table-head shipping-list-row" role="row">
                <span role="columnheader">{t('shipping.column.shipment')}</span>
                <span role="columnheader">{t('common.order')}</span>
                <span role="columnheader">{t('shipping.column.state')}</span>
                <span role="columnheader">{t('shipping.column.providerSync')}</span>
                <span role="columnheader">{t('shipping.column.deliveryUpdated')}</span>
              </div>
              {items.map((shipment) => (
                <Link
                  className="order-table-row order-table-link shipping-list-row"
                  href={`/shipping/${shipment.id}`}
                  key={shipment.id}
                >
                  <span data-label={t('shipping.column.shipment')}>
                    <strong>
                      {shipment.trackingNumber ? (
                        <bdi>{shipment.trackingNumber}</bdi>
                      ) : (
                        t('shipping.trackingPending')
                      )}
                    </strong>
                    <small>
                      <bdi>{shipment.id}</bdi>
                    </small>
                  </span>
                  <span data-label={t('common.order')}>
                    <strong>
                      <bdi>{orderNumbers.get(shipment.orderId) ?? shipment.orderId}</bdi>
                    </strong>
                    <small>
                      <bdi>{shipment.fulfillmentId}</bdi>
                    </small>
                  </span>
                  <span data-label={t('shipping.column.state')}>
                    <Status locale={locale} value={shipment.status} />
                  </span>
                  <span data-label={t('shipping.column.providerSync')}>
                    {enumLabel(locale, 'workflowState', shipment.providerSyncState)}
                  </span>
                  <span data-label={t('shipping.column.deliveryUpdated')}>
                    {shipment.estimatedDeliveryAt
                      ? t('shipping.eta', {
                          date: formatDateTime(locale, shipment.estimatedDeliveryAt),
                        })
                      : t('shipping.etaUnavailable')}
                    <small>
                      {t('shipping.updatedAt', {
                        date: formatDateTime(locale, shipment.updatedAt),
                      })}
                    </small>
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ) : (
          <section className="state-panel customer-state">
            <h2>{t('shipping.emptyTitle')}</h2>
            <p>{t('shipping.emptyDescription')}</p>
          </section>
        )
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('shipping.unavailableTitle')}</h2>
          <p>{t(shipments.detail)}</p>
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

function Status({ locale, value }: { locale: Locale; value: string }) {
  const className = value === 'EXCEPTION' ? 'status-pill shipping-status-exception' : 'status-pill';
  return <span className={className}>{enumLabel(locale, 'shipmentStatus', value)}</span>;
}

async function loadShipments(): Promise<
  { kind: 'success'; items: ShipmentItem[] } | { kind: 'error'; detail: MessageKey }
> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error', detail: 'common.signInFirst' };
  try {
    const response = await fetch(new URL('/v1/shipping/shipments?limit=100', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (!response.ok) return { kind: 'error', detail: 'shipping.error.requestFailed' };
    const payload = (await response.json()) as { items?: ShipmentItem[] };
    return { kind: 'success', items: Array.isArray(payload.items) ? payload.items : [] };
  } catch {
    return { kind: 'error', detail: 'shipping.error.apiUnavailable' };
  }
}

async function loadOrders(): Promise<{ kind: 'success'; items: OrderItem[] } | { kind: 'error' }> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/commerce/orders?limit=100', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (!response.ok) return { kind: 'error' };
    const payload = (await response.json()) as { items?: OrderItem[] };
    return { kind: 'success', items: Array.isArray(payload.items) ? payload.items : [] };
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
