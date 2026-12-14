import type { Metadata } from 'next';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { enumLabel, type EnumGroup } from '../../i18n/enums';
import { formatNumber, type Locale } from '../../i18n/locale';
import { translator, type MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import './routing.css';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('shipping.routing.title')} | ${t('shell.brand')}` };
}

export const dynamic = 'force-dynamic';

interface LocationItem {
  id: string;
  parentId: string | null;
  level: 'COUNTRY' | 'REGION' | 'CITY' | 'DISTRICT';
  countryCode: string;
  code: string;
  name: string;
  aliases: unknown;
  status: string;
}

interface ZoneItem {
  id: string;
  code: string;
  name: string;
  priority: number;
  status: string;
}

interface ZoneLocationItem {
  zone_id?: string;
  zone_code?: string;
  zone_name?: string;
  location_id?: string;
  location_level?: string;
  location_code?: string;
  location_name?: string;
  include_descendants?: boolean;
}

interface CarrierMappingItem {
  id?: string;
  carrier_account_id?: string;
  carrier_name?: string;
  location_id?: string;
  location_level?: string;
  location_name?: string;
  external_code?: string;
  external_name?: string | null;
  state?: string;
}

interface ServiceZoneRuleItem {
  carrier_account_id?: string;
  carrier_name?: string;
  carrier_service_id?: string;
  service_name?: string;
  zone_id?: string;
  zone_name?: string;
  eligibility?: string;
}

interface RoutingCatalog {
  locations: LocationItem[];
  zones: ZoneItem[];
  zoneLocations: ZoneLocationItem[];
  carrierMappings: CarrierMappingItem[];
  serviceZoneRules: ServiceZoneRuleItem[];
}

type LoadResult =
  | { kind: 'success'; catalog: RoutingCatalog }
  | { kind: 'error'; detail: MessageKey };

export default async function ShippingRoutingPage() {
  const { locale, t } = await getTranslations();
  const result = await loadRoutingCatalog();

  return (
    <main className="customers-page shipping-routing-page">
      <header className="customer-profile-header shipping-routing-header">
        <div>
          <p className="eyebrow">{t('shipping.routing.eyebrow')}</p>
          <h1>{t('shipping.routing.title')}</h1>
          <p>{t('shipping.routing.description')}</p>
        </div>
        <Link className="shipping-routing-back" href="/shipping">
          {t('shipping.routing.back')}
        </Link>
      </header>

      {result.kind === 'success' ? (
        <RoutingWorkspace catalog={result.catalog} locale={locale} />
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('shipping.routing.unavailableTitle')}</h2>
          <p>{t(result.detail)}</p>
        </section>
      )}
    </main>
  );
}

function RoutingWorkspace({ catalog, locale }: { catalog: RoutingCatalog; locale: Locale }) {
  const t = translator(locale);
  const activeLocations = catalog.locations.filter((item) => item.status === 'ACTIVE');
  const activeZones = catalog.zones.filter((item) => item.status === 'ACTIVE');
  const allowedRules = catalog.serviceZoneRules.filter(
    (item) => item.eligibility === 'ALLOWED',
  ).length;
  const blockedRules = catalog.serviceZoneRules.filter(
    (item) => item.eligibility === 'BLOCKED',
  ).length;

  return (
    <>
      <section className="shipping-routing-summary" aria-label={t('shipping.routing.summaryLabel')}>
        <RoutingMetric
          label={t('shipping.routing.metric.locations')}
          value={formatNumber(locale, activeLocations.length)}
        />
        <RoutingMetric
          label={t('shipping.routing.metric.zones')}
          value={formatNumber(locale, activeZones.length)}
        />
        <RoutingMetric
          label={t('shipping.routing.metric.mappings')}
          value={formatNumber(locale, catalog.carrierMappings.length)}
        />
        <RoutingMetric
          label={t('shipping.routing.metric.rules')}
          value={t('shipping.routing.rulesValue', {
            allowed: formatNumber(locale, allowedRules),
            blocked: formatNumber(locale, blockedRules),
          })}
        />
      </section>

      <section className="shipping-routing-grid">
        <article className="shipping-routing-card shipping-routing-card-wide">
          <div className="shipping-routing-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.routing.geographyEyebrow')}</p>
              <h2>{t('shipping.routing.hierarchyTitle')}</h2>
            </div>
            <span className="shipping-routing-count">
              {formatNumber(locale, catalog.locations.length)}
            </span>
          </div>
          {catalog.locations.length ? (
            <div
              className="shipping-routing-table"
              role="table"
              aria-label={t('shipping.routing.locationsLabel')}
            >
              <div className="shipping-routing-row shipping-routing-row-head" role="row">
                <span role="columnheader">{t('shipping.routing.column.level')}</span>
                <span role="columnheader">{t('shipping.routing.column.location')}</span>
                <span role="columnheader">{t('shipping.routing.column.code')}</span>
                <span role="columnheader">{t('shipping.routing.column.parent')}</span>
              </div>
              {catalog.locations.map((location) => (
                <div className="shipping-routing-row" key={location.id} role="row">
                  <span data-label={t('shipping.routing.column.level')}>
                    <RoutingStatus group="locationLevel" locale={locale} value={location.level} />
                  </span>
                  <span data-label={t('shipping.routing.column.location')}>
                    <strong>
                      <bdi>{location.name}</bdi>
                    </strong>
                    <small>
                      <bdi>{location.countryCode}</bdi>
                    </small>
                  </span>
                  <span data-label={t('shipping.routing.column.code')}>
                    <bdi>{location.code}</bdi>
                  </span>
                  <span data-label={t('shipping.routing.column.parent')}>
                    {location.parentId ? (
                      <bdi>{location.parentId}</bdi>
                    ) : (
                      t('shipping.routing.root')
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState text={t('shipping.routing.noLocations')} />
          )}
        </article>

        <article className="shipping-routing-card">
          <div className="shipping-routing-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.routing.zonesEyebrow')}</p>
              <h2>{t('shipping.routing.zonesTitle')}</h2>
            </div>
            <span className="shipping-routing-count">
              {formatNumber(locale, catalog.zones.length)}
            </span>
          </div>
          {catalog.zones.length ? (
            <div className="shipping-routing-stack">
              {catalog.zones.map((zone) => (
                <div className="shipping-routing-stack-row" key={zone.id}>
                  <div>
                    <strong>
                      <bdi>{zone.name}</bdi>
                    </strong>
                    <small>
                      <bdi>{zone.code}</bdi>
                    </small>
                  </div>
                  <div className="shipping-routing-stack-meta">
                    <RoutingStatus group="routingStatus" locale={locale} value={zone.status} />
                    <span>
                      {t('shipping.routing.priority', {
                        priority: formatNumber(locale, zone.priority),
                      })}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState text={t('shipping.routing.noZones')} />
          )}
        </article>

        <article className="shipping-routing-card">
          <div className="shipping-routing-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.routing.membershipEyebrow')}</p>
              <h2>{t('shipping.routing.coverageTitle')}</h2>
            </div>
            <span className="shipping-routing-count">
              {formatNumber(locale, catalog.zoneLocations.length)}
            </span>
          </div>
          {catalog.zoneLocations.length ? (
            <div className="shipping-routing-stack">
              {catalog.zoneLocations.map((membership, index) => (
                <div
                  className="shipping-routing-stack-row"
                  key={`${membership.zone_id ?? 'zone'}:${membership.location_id ?? String(index)}`}
                >
                  <div>
                    <strong>
                      <bdi>
                        {membership.zone_name ??
                          membership.zone_code ??
                          t('shipping.routing.zoneFallback')}
                      </bdi>
                    </strong>
                    <small>
                      {membership.location_level
                        ? enumLabel(locale, 'locationLevel', membership.location_level)
                        : enumLabel(locale, 'locationLevel', 'LOCATION')}{' '}
                      ·{' '}
                      <bdi>
                        {membership.location_name ??
                          membership.location_code ??
                          t('shipping.routing.unknown')}
                      </bdi>
                    </small>
                  </div>
                  <RoutingStatus
                    group="routingStatus"
                    locale={locale}
                    value={membership.include_descendants ? 'DESCENDANTS' : 'EXACT'}
                  />
                </div>
              ))}
            </div>
          ) : (
            <EmptyState text={t('shipping.routing.noMembership')} />
          )}
        </article>

        <article className="shipping-routing-card shipping-routing-card-wide">
          <div className="shipping-routing-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.routing.carrierEyebrow')}</p>
              <h2>{t('shipping.routing.mappingsTitle')}</h2>
            </div>
            <span className="shipping-routing-count">
              {formatNumber(locale, catalog.carrierMappings.length)}
            </span>
          </div>
          {catalog.carrierMappings.length ? (
            <div
              className="shipping-routing-table"
              role="table"
              aria-label={t('shipping.routing.mappingsLabel')}
            >
              <div className="shipping-routing-row shipping-routing-row-head" role="row">
                <span role="columnheader">{t('shipping.routing.column.carrier')}</span>
                <span role="columnheader">{t('shipping.routing.column.location')}</span>
                <span role="columnheader">{t('shipping.routing.column.providerCode')}</span>
                <span role="columnheader">{t('shipping.column.state')}</span>
              </div>
              {catalog.carrierMappings.map((mapping, index) => (
                <div className="shipping-routing-row" key={mapping.id ?? String(index)} role="row">
                  <span data-label={t('shipping.routing.column.carrier')}>
                    <strong>
                      <bdi>{mapping.carrier_name ?? t('shipping.routing.carrierFallback')}</bdi>
                    </strong>
                  </span>
                  <span data-label={t('shipping.routing.column.location')}>
                    <strong>
                      <bdi>{mapping.location_name ?? t('shipping.routing.locationFallback')}</bdi>
                    </strong>
                    <small>
                      {enumLabel(locale, 'locationLevel', mapping.location_level ?? 'LOCATION')}
                    </small>
                  </span>
                  <span data-label={t('shipping.routing.column.providerCode')}>
                    {mapping.external_code ? <bdi>{mapping.external_code}</bdi> : '—'}
                  </span>
                  <span data-label={t('shipping.column.state')}>
                    <RoutingStatus
                      group="routingStatus"
                      locale={locale}
                      value={mapping.state ?? 'UNKNOWN'}
                    />
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState text={t('shipping.routing.noMappings')} />
          )}
        </article>

        <article className="shipping-routing-card shipping-routing-card-wide">
          <div className="shipping-routing-card-heading">
            <div>
              <p className="eyebrow">{t('shipping.routing.eligibilityEyebrow')}</p>
              <h2>{t('shipping.routing.policyTitle')}</h2>
            </div>
            <span className="shipping-routing-count">
              {formatNumber(locale, catalog.serviceZoneRules.length)}
            </span>
          </div>
          {catalog.serviceZoneRules.length ? (
            <div
              className="shipping-routing-table"
              role="table"
              aria-label={t('shipping.routing.eligibilityLabel')}
            >
              <div className="shipping-routing-row shipping-routing-row-head" role="row">
                <span role="columnheader">{t('shipping.routing.column.carrier')}</span>
                <span role="columnheader">{t('shipping.routing.column.service')}</span>
                <span role="columnheader">{t('shipping.routing.column.zone')}</span>
                <span role="columnheader">{t('shipping.routing.column.eligibility')}</span>
              </div>
              {catalog.serviceZoneRules.map((rule, index) => (
                <div
                  className="shipping-routing-row"
                  key={`${rule.carrier_service_id ?? 'service'}:${rule.zone_id ?? String(index)}`}
                  role="row"
                >
                  <span data-label={t('shipping.routing.column.carrier')}>
                    <bdi>{rule.carrier_name ?? t('shipping.routing.carrierFallback')}</bdi>
                  </span>
                  <span data-label={t('shipping.routing.column.service')}>
                    <strong>
                      <bdi>{rule.service_name ?? t('shipping.routing.serviceFallback')}</bdi>
                    </strong>
                  </span>
                  <span data-label={t('shipping.routing.column.zone')}>
                    <bdi>{rule.zone_name ?? t('shipping.routing.zoneFallback')}</bdi>
                  </span>
                  <span data-label={t('shipping.routing.column.eligibility')}>
                    <RoutingStatus
                      group="routingStatus"
                      locale={locale}
                      value={rule.eligibility ?? 'UNKNOWN'}
                    />
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState text={t('shipping.routing.noRules')} />
          )}
        </article>
      </section>
    </>
  );
}

function RoutingMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="shipping-routing-metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
}

function RoutingStatus({
  group,
  locale,
  value,
}: {
  group: EnumGroup;
  locale: Locale;
  value: string;
}) {
  const normalized = value.toLowerCase().replaceAll('_', '-');
  return (
    <span className={`shipping-routing-status shipping-routing-status-${normalized}`}>
      {enumLabel(locale, group, value)}
    </span>
  );
}

function EmptyState({ text }: { text: string }) {
  return <p className="shipping-routing-empty">{text}</p>;
}

async function loadRoutingCatalog(): Promise<LoadResult> {
  const session = await sessionHeaders();
  if (!session) return { kind: 'error', detail: 'common.signInFirst' };

  try {
    const response = await fetch(new URL('/v1/shipping/routing/catalog', session.baseUrl), {
      headers: session.headers,
      cache: 'no-store',
    });
    if (!response.ok) {
      return { kind: 'error', detail: 'shipping.routing.error.requestFailed' };
    }
    const payload = (await response.json()) as Partial<RoutingCatalog>;
    return {
      kind: 'success',
      catalog: {
        locations: Array.isArray(payload.locations) ? payload.locations : [],
        zones: Array.isArray(payload.zones) ? payload.zones : [],
        zoneLocations: Array.isArray(payload.zoneLocations) ? payload.zoneLocations : [],
        carrierMappings: Array.isArray(payload.carrierMappings) ? payload.carrierMappings : [],
        serviceZoneRules: Array.isArray(payload.serviceZoneRules) ? payload.serviceZoneRules : [],
      },
    };
  } catch {
    return { kind: 'error', detail: 'shipping.routing.error.apiUnavailable' };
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
