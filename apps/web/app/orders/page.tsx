import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatMoneyMinor, type Locale } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('orders.title')} | ${t('shell.brand')}` };
}

export const dynamic = 'force-dynamic';

interface OrderItem {
  id: string;
  storeId: string;
  customerId: string | null;
  orderNumber: string;
  status: string;
  financialStatus: string;
  fulfillmentStatus: string;
  currency: string;
  totalMinor: string;
  createdAt: string;
  updatedAt: string;
}

interface StoreItem {
  id: string;
  name: string;
  status: string;
  defaultCurrency: string;
}

export default async function OrdersPage() {
  const { locale, t } = await getTranslations();
  const [orders, stores] = await Promise.all([loadOrders(), loadStores()]);
  const storeNames = new Map(
    stores.kind === 'success' ? stores.items.map((store) => [store.id, store.name] as const) : [],
  );
  return (
    <main className="customers-page">
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('orders.eyebrow')}</p>
          <h1>{t('orders.title')}</h1>
          <p>{t('orders.description')}</p>
        </div>
      </header>

      {stores.kind === 'success' && stores.items.length ? (
        <section className="order-summary-strip" aria-label={t('orders.storesLabel')}>
          {stores.items.map((store) => (
            <div className="order-summary-metric" key={store.id}>
              <strong>
                <bdi>{store.name}</bdi>
              </strong>
              <span>{enumLabel(locale, 'storeStatus', store.status)}</span>
              <small>
                <bdi>{store.defaultCurrency}</bdi>
              </small>
            </div>
          ))}
        </section>
      ) : null}

      {orders.kind === 'success' ? (
        orders.items.length ? (
          <section className="customer-card customer-card-wide order-list-card">
            <div className="order-table" role="table" aria-label={t('orders.listLabel')}>
              <div className="order-table-row order-table-head" role="row">
                <span role="columnheader">{t('orders.column.order')}</span>
                <span role="columnheader">{t('common.store')}</span>
                <span role="columnheader">{t('orders.column.commercialState')}</span>
                <span role="columnheader">{t('orders.column.total')}</span>
                <span role="columnheader">{t('orders.column.updated')}</span>
              </div>
              {orders.items.map((order) => (
                <Link
                  className="order-table-row order-table-link"
                  href={`/orders/${order.id}`}
                  key={order.id}
                >
                  <span>
                    <strong>
                      <bdi>{order.orderNumber}</bdi>
                    </strong>
                    <small>
                      <bdi>{order.id}</bdi>
                    </small>
                  </span>
                  <span>
                    <bdi>{storeNames.get(order.storeId) ?? order.storeId}</bdi>
                  </span>
                  <span>
                    {enumLabel(locale, 'orderStatus', order.status)}
                    <small>
                      {enumLabel(locale, 'financialStatus', order.financialStatus)} ·{' '}
                      {enumLabel(locale, 'fulfillmentStatus', order.fulfillmentStatus)}
                    </small>
                  </span>
                  <span>{formatMoney(locale, order.totalMinor, order.currency)}</span>
                  <span>{formatDateTime(locale, order.updatedAt)}</span>
                </Link>
              ))}
            </div>
          </section>
        ) : (
          <section className="state-panel customer-state">
            <h2>{t('orders.emptyTitle')}</h2>
            <p>{t('orders.emptyDescription')}</p>
          </section>
        )
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('orders.unavailableTitle')}</h2>
          <p>{t(orders.detail)}</p>
        </section>
      )}
    </main>
  );
}

async function loadOrders(): Promise<
  { kind: 'success'; items: OrderItem[] } | { kind: 'error'; detail: MessageKey }
> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error', detail: 'common.signInFirst' };
  try {
    const response = await fetch(new URL('/v1/commerce/orders?limit=100', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (!response.ok) return { kind: 'error', detail: 'orders.error.requestFailed' };
    const payload = (await response.json()) as { items?: OrderItem[] };
    return { kind: 'success', items: Array.isArray(payload.items) ? payload.items : [] };
  } catch {
    return { kind: 'error', detail: 'orders.error.apiUnavailable' };
  }
}

async function loadStores(): Promise<{ kind: 'success'; items: StoreItem[] } | { kind: 'error' }> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/commerce/stores', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (!response.ok) return { kind: 'error' };
    const payload = (await response.json()) as { items?: StoreItem[] };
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

function formatMoney(locale: Locale, minor: string, currency: string): string {
  const value = Number(minor);
  if (!Number.isSafeInteger(value)) return `${minor} ${currency}`;
  return formatMoneyMinor(locale, value, currency);
}
