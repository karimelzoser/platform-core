import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, formatMoneyMinor, formatNumber, type Locale } from '../../i18n/locale';
import { translate, translatePlural, type MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { ShippingRescueControls } from '../shipping-rescue-controls';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('shipping.column.shipment')} | ${t('shell.brand')}` };
}

export const dynamic = 'force-dynamic';

interface ShipmentRecord {
  id: string;
  store_id: string;
  order_id: string;
  fulfillment_id: string;
  status: string;
  tracking_number: string | null;
  tracking_url: string | null;
  destination: Record<string, unknown>;
  declared_value_minor: string | null;
  declared_value_currency: string | null;
  estimated_delivery_at: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  last_tracking_at: string | null;
  provider_sync_state: string;
  updated_at: string;
}

interface ShipmentDetail {
  shipment: ShipmentRecord;
  packages: readonly {
    id: string;
    sequence: number;
    status: string;
    weight_grams: number | null;
    tracking_number: string | null;
    tracking_url: string | null;
  }[];
  trackingEvents: readonly {
    id: string;
    event_type: string;
    normalized_status: string;
    raw_code: string | null;
    description: string | null;
    location_name: string | null;
    country_code: string | null;
    occurred_at: string;
    source_type: string;
  }[];
  deliveryAttempts: readonly {
    id: string;
    attempt_number: number;
    state: string;
    attempted_at: string | null;
    next_attempt_at: string | null;
    failure_reason: string | null;
  }[];
  rescueCases: readonly {
    id: string;
    state: string;
    trigger_reason: string;
    priority: string;
    assigned_actor_id: string | null;
    summary: string;
    due_at: string | null;
    resolved_at: string | null;
    updated_at: string;
  }[];
  providerActions: readonly {
    provider_action_id: string;
    operation: string;
    state: string;
    created_at: string;
    completed_at: string | null;
  }[];
}

interface SessionAccess {
  permissions: string[];
}

interface OrderSummary {
  order: { orderNumber: string };
}

export default async function ShipmentPage({
  params,
}: {
  params: Promise<{ shipmentId: string }>;
}) {
  const { locale, t } = await getTranslations();
  const { shipmentId } = await params;
  const result = await loadShipment(shipmentId);
  if (result.kind === 'error')
    return (
      <main className="customers-page">
        <Link className="back-link" href="/shipping">
          {t('shipping.back')}
        </Link>
        <section className="state-panel customer-state">
          <h1>{t('shipping.detailUnavailableTitle')}</h1>
          <p>{t(result.detail)}</p>
        </section>
      </main>
    );

  const detail = result.detail;
  const shipment = detail.shipment;
  const [access, order] = await Promise.all([loadAccess(), loadOrder(shipment.order_id)]);
  const permissions = access.kind === 'success' ? access.access.permissions : [];
  const orderNumber =
    order.kind === 'success' ? order.summary.order.orderNumber : shipment.order_id;
  const destination = shipment.destination;
  const activeRescue = detail.rescueCases.find(
    (rescue) => !['RESOLVED', 'CANCELLED'].includes(rescue.state),
  );

  return (
    <main className="customers-page">
      <Link className="back-link" href="/shipping">
        {t('shipping.back')}
      </Link>
      <header className="customer-profile-header order-profile-header">
        <div>
          <p className="eyebrow">{t('shipping.eyebrowOrder', { number: orderNumber })}</p>
          <h1>
            {shipment.tracking_number ? (
              <bdi>{shipment.tracking_number}</bdi>
            ) : (
              t('shipping.trackingPending')
            )}
          </h1>
          <p>
            <bdi>{shipment.id}</bdi>
          </p>
        </div>
        <div className="order-status-stack" aria-label={t('shipping.stateLabel')}>
          <span
            className={
              shipment.status === 'EXCEPTION'
                ? 'status-pill shipping-status-exception'
                : 'status-pill'
            }
          >
            {enumLabel(locale, 'shipmentStatus', shipment.status)}
          </span>
          <span>{enumLabel(locale, 'workflowState', shipment.provider_sync_state)}</span>
        </div>
      </header>

      <section className="shipping-summary-strip" aria-label={t('shipping.detailSummaryLabel')}>
        <SummaryMetric label={t('shipping.metric.order')} value={orderNumber} />
        <SummaryMetric
          label={t('shipping.metric.estimatedDelivery')}
          value={formatDate(locale, shipment.estimated_delivery_at, t('shipping.notAvailable'))}
        />
        <SummaryMetric
          label={t('shipping.metric.lastTracking')}
          value={formatDate(locale, shipment.last_tracking_at, t('shipping.noTrackingEvent'))}
        />
        <SummaryMetric
          label={t('shipping.metric.declaredValue')}
          value={formatMoney(
            locale,
            shipment.declared_value_minor,
            shipment.declared_value_currency,
          )}
        />
      </section>

      <div className="shipping-detail-grid">
        <section className="customer-card">
          <div className="order-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.destinationEyebrow')}</p>
              <h2>{t('shipping.destinationTitle')}</h2>
            </div>
          </div>
          <address className="shipping-address">
            <strong>
              {stringField(destination, 'name') ?? t('shipping.recipientNotSupplied')}
            </strong>
            <span>{stringField(destination, 'line1') ?? t('shipping.addressLineUnavailable')}</span>
            {stringField(destination, 'line2') ? (
              <span>{stringField(destination, 'line2')}</span>
            ) : null}
            <span>
              {[stringField(destination, 'city'), stringField(destination, 'region')]
                .filter(Boolean)
                .join(', ')}
            </span>
            <span>
              {stringField(destination, 'countryCode') ?? t('shipping.countryUnavailable')}
            </span>
            {stringField(destination, 'phone') ? (
              <span>{stringField(destination, 'phone')}</span>
            ) : null}
          </address>
          <p>
            <Link href={`/orders/${shipment.order_id}`}>{t('shipping.openOrder')}</Link>
          </p>
          {shipment.tracking_url ? (
            <p>
              <a
                className="shipping-tracking-link"
                href={shipment.tracking_url}
                rel="noreferrer"
                target="_blank"
              >
                {t('shipping.openCarrierTracking')}
              </a>
            </p>
          ) : null}
        </section>

        <section className="customer-card">
          <div className="order-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.packagesEyebrow')}</p>
              <h2>{t('shipping.packagesTitle')}</h2>
            </div>
            <span className="status-pill">{formatNumber(locale, detail.packages.length)}</span>
          </div>
          {detail.packages.length ? (
            <ul className="detail-list">
              {detail.packages.map((item) => (
                <li key={item.id}>
                  <strong>
                    {t('shipping.packageNumber', {
                      number: formatNumber(locale, item.sequence),
                    })}
                  </strong>
                  <span>
                    {item.tracking_number ? (
                      <bdi>{item.tracking_number}</bdi>
                    ) : (
                      t('shipping.trackingInherited')
                    )}
                  </span>
                  <small>
                    {enumLabel(locale, 'shipmentStatus', item.status)}
                    {item.weight_grams === null
                      ? ''
                      : t('shipping.weightGrams', {
                          grams: formatNumber(locale, item.weight_grams),
                        })}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('shipping.noPackages')}</p>
          )}
        </section>

        <section className="customer-card customer-card-wide">
          <div className="order-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.trackingEyebrow')}</p>
              <h2>{t('shipping.trackingTitle')}</h2>
            </div>
            <span className="status-pill">
              {translatePlural(locale, 'shipping.eventsCount', detail.trackingEvents.length)}
            </span>
          </div>
          {detail.trackingEvents.length ? (
            <ol className="shipping-timeline">
              {detail.trackingEvents.map((event) => (
                <li key={event.id}>
                  <div aria-hidden="true" />
                  <div>
                    <strong>{enumLabel(locale, 'trackingEvent', event.event_type)}</strong>
                    <span>
                      {event.description ??
                        enumLabel(locale, 'shipmentStatus', event.normalized_status)}
                    </span>
                    <small>
                      {formatDate(locale, event.occurred_at)}
                      {event.location_name ? ` · ${event.location_name}` : ''}
                      {event.raw_code ? (
                        <>
                          {' · '}
                          <code>{event.raw_code}</code>
                        </>
                      ) : (
                        ''
                      )}
                    </small>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">{t('shipping.noTrackingEvents')}</p>
          )}
        </section>

        <section className="customer-card">
          <div className="order-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.rescueEyebrow')}</p>
              <h2>{t('shipping.rescueTitle')}</h2>
            </div>
            {activeRescue ? (
              <span className="status-pill">
                {enumLabel(locale, 'priority', activeRescue.priority)}
              </span>
            ) : null}
          </div>
          {detail.rescueCases.length ? (
            <ul className="detail-list">
              {detail.rescueCases.map((rescue) => (
                <li key={rescue.id}>
                  <strong>{enumLabel(locale, 'rescueState', rescue.state)}</strong>
                  <span>{rescue.summary}</span>
                  <small>
                    {t('shipping.rescueUpdated', {
                      reason: enumLabel(locale, 'rescueTrigger', rescue.trigger_reason),
                      date: formatDate(locale, rescue.updated_at),
                    })}
                  </small>
                  {rescue.id === activeRescue?.id ? (
                    <ShippingRescueControls
                      permissions={permissions}
                      rescueCaseId={rescue.id}
                      shipmentId={shipment.id}
                      state={rescue.state}
                      storeId={shipment.store_id}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('shipping.noRescueCase')}</p>
          )}
        </section>

        <section className="customer-card">
          <p className="eyebrow">{t('shipping.attemptsEyebrow')}</p>
          <h2>{t('shipping.attemptsTitle')}</h2>
          {detail.deliveryAttempts.length ? (
            <ul className="detail-list">
              {detail.deliveryAttempts.map((attempt) => (
                <li key={attempt.id}>
                  <strong>
                    {t('shipping.attemptNumber', {
                      number: formatNumber(locale, attempt.attempt_number),
                      state: enumLabel(locale, 'attemptState', attempt.state),
                    })}
                  </strong>
                  <span>{attempt.failure_reason ?? t('shipping.noFailureReason')}</span>
                  <small>
                    {formatDate(locale, attempt.attempted_at, t('shipping.notAttempted'))}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('shipping.noAttempts')}</p>
          )}
        </section>

        <section className="customer-card customer-card-wide">
          <p className="eyebrow">{t('shipping.providerEyebrow')}</p>
          <h2>{t('shipping.providerTitle')}</h2>
          {detail.providerActions.length ? (
            <ul className="detail-list">
              {detail.providerActions.map((action) => (
                <li key={action.provider_action_id}>
                  <strong>{enumLabel(locale, 'providerOperation', action.operation)}</strong>
                  <span>
                    <bdi>{action.provider_action_id}</bdi>
                  </span>
                  <small>
                    {enumLabel(locale, 'workflowState', action.state)} ·{' '}
                    {formatDate(locale, action.created_at)}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('shipping.noProviderActions')}</p>
          )}
        </section>
      </div>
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

async function loadShipment(
  shipmentId: string,
): Promise<{ kind: 'success'; detail: ShipmentDetail } | { kind: 'error'; detail: MessageKey }> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error', detail: 'common.signInFirst' };
  try {
    const response = await fetch(new URL(`/v1/shipping/shipments/${shipmentId}`, session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (response.status === 404) return { kind: 'error', detail: 'shipping.error.notFound' };
    if (!response.ok) return { kind: 'error', detail: 'shipping.error.requestFailed' };
    return { kind: 'success', detail: (await response.json()) as ShipmentDetail };
  } catch {
    return { kind: 'error', detail: 'shipping.error.apiUnavailable' };
  }
}

async function loadOrder(
  orderId: string,
): Promise<{ kind: 'success'; summary: OrderSummary } | { kind: 'error' }> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error' };
  try {
    const response = await fetch(new URL(`/v1/commerce/orders/${orderId}`, session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    return response.ok
      ? { kind: 'success', summary: (await response.json()) as OrderSummary }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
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

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key];
  return typeof field === 'string' && field.trim() ? field : undefined;
}

function formatDate(locale: Locale, value: string | null, fallback = '—'): string {
  return value ? formatDateTime(locale, value) : fallback;
}

function formatMoney(locale: Locale, minor: string | null, currency: string | null): string {
  if (minor === null || currency === null) return translate(locale, 'shipping.notDeclared');
  const value = Number(minor);
  if (!Number.isSafeInteger(value)) return `${minor} ${currency}`;
  return formatMoneyMinor(locale, value, currency);
}
