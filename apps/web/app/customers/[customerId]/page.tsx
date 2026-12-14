import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, type Locale } from '../../i18n/locale';
import { translate, type MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { SegmentAssignmentForm } from './segment-assignment-form';
import { SuppressionForm } from './suppression-form';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: t('customerDetail.metaTitle') };
}

interface CustomerDetail {
  id: string;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  status: string;
  preferredLanguage: string | null;
  timezone: string | null;
  contacts: readonly {
    id: string;
    channel: string;
    value: string;
    normalizedValue: string;
    label: string | null;
    isPrimary: boolean;
    isVerified: boolean;
    status: string;
  }[];
  identities: readonly {
    id: string;
    keyType: string;
    keyValue: string;
    state: string;
    verified: boolean;
  }[];
  preferences: readonly {
    channel: string;
    status: 'UNKNOWN' | 'OPTED_IN' | 'OPTED_OUT';
    reason: string | null;
    capturedAt: string | null;
    suppressedUntil: string | null;
  }[];
  tags: readonly { id: string; name: string }[];
  duplicateCandidates: readonly {
    id: string;
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
    matchedChannels: readonly string[];
  }[];
}

interface CustomerSegment {
  id: string;
  name: string;
  mode: 'STATIC' | 'DYNAMIC';
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
}

interface CustomerTimelineItem {
  id: string;
  kind: 'AUDIT' | 'MERGE';
  action: string;
  actorType: string | null;
  detail: string | null;
  occurredAt: string;
}

export default async function CustomerDetailPage({
  params,
}: {
  params: Promise<{ customerId: string }>;
}) {
  const { locale, t } = await getTranslations();
  const { customerId } = await params;
  const [result, segmentResult, timelineResult] = await Promise.all([
    loadCustomer(locale, customerId),
    loadSegments(),
    loadTimeline(customerId),
  ]);
  if (result.kind === 'not_found') notFound();
  if (result.kind !== 'success') {
    return (
      <main className="customers-page">
        <a className="back-link" href="/customers">
          {t('customerDetail.back')}
        </a>
        <section className="state-panel customer-state" aria-live="polite">
          <h1>{t(result.title)}</h1>
          <p>{result.detail}</p>
        </section>
      </main>
    );
  }
  const customer = result.data;
  return (
    <main className="customers-page" aria-labelledby="customer-name">
      <a className="back-link" href="/customers">
        {t('customerDetail.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('customerDetail.eyebrow')}</p>
          <h1 id="customer-name">{displayName(locale, customer)}</h1>
          <p>{customer.companyName ?? t('customerDetail.individual')}</p>
        </div>
        <span className="status-pill">{enumLabel(locale, 'customerStatus', customer.status)}</span>
      </header>
      <div className="customer-detail-grid">
        <section className="customer-card" aria-labelledby="contact-heading">
          <h2 id="contact-heading">{t('customerDetail.contactPoints')}</h2>
          {customer.contacts.length ? (
            <ul className="detail-list">
              {customer.contacts.map((contact) => (
                <li key={contact.id}>
                  <strong>{enumLabel(locale, 'channel', contact.channel)}</strong>
                  <span>
                    <bdi>{contact.value}</bdi>
                  </span>
                  <small>
                    {contact.isPrimary ? t('customerDetail.primary') : ''}
                    {contact.isVerified
                      ? t('customerDetail.verified')
                      : enumLabel(locale, 'contactStatus', contact.status)}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('customerDetail.noContacts')}</p>
          )}
        </section>
        <section className="customer-card" aria-labelledby="profile-heading">
          <h2 id="profile-heading">{t('customerDetail.profile')}</h2>
          <dl className="detail-list definitions">
            <div>
              <dt>{t('customerDetail.language')}</dt>
              <dd>{customer.preferredLanguage ?? t('customerDetail.notSet')}</dd>
            </div>
            <div>
              <dt>{t('customerDetail.timezone')}</dt>
              <dd>{customer.timezone ?? t('customerDetail.notSet')}</dd>
            </div>
            <div>
              <dt>{t('customerDetail.tags')}</dt>
              <dd>
                {customer.tags.length
                  ? customer.tags.map((tag) => tag.name).join(', ')
                  : t('customerDetail.none')}
              </dd>
            </div>
          </dl>
        </section>
        <section className="customer-card" aria-labelledby="segments-heading">
          <h2 id="segments-heading">{t('customerDetail.staticSegments')}</h2>
          {segmentResult.kind === 'success' ? (
            <SegmentAssignmentForm
              customerId={customer.id}
              segments={segmentResult.data.filter(
                (segment) => segment.mode === 'STATIC' && segment.status === 'ACTIVE',
              )}
            />
          ) : (
            <p className="muted">{t('customerDetail.segmentsUnavailable')}</p>
          )}
          <p className="muted">{t('customerDetail.dynamicNote')}</p>
        </section>
        <section className="customer-card" aria-labelledby="consent-heading">
          <h2 id="consent-heading">{t('customerDetail.consent')}</h2>
          {customer.preferences.length ? (
            <ul className="detail-list">
              {customer.preferences.map((preference) => (
                <li key={preference.channel}>
                  <strong>{enumLabel(locale, 'channel', preference.channel)}</strong>
                  <span>{enumLabel(locale, 'consentStatus', preference.status)}</span>
                  <small>{preference.reason ?? t('customerDetail.noReason')}</small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('customerDetail.noPreferences')}</p>
          )}
          <SuppressionForm customerId={customer.id} />
        </section>
        <section className="customer-card customer-card-wide" aria-labelledby="identity-heading">
          <h2 id="identity-heading">{t('customerDetail.identities')}</h2>
          {customer.identities.length ? (
            <ul className="detail-list">
              {customer.identities.map((identity) => (
                <li key={identity.id}>
                  <strong>
                    <code>{identity.keyType}</code>
                  </strong>
                  <span>
                    <bdi>{identity.keyValue}</bdi>
                  </span>
                  <small>
                    {identity.verified
                      ? t('customerDetail.verified')
                      : enumLabel(locale, 'identityState', identity.state)}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('customerDetail.noIdentities')}</p>
          )}
        </section>
        <section className="customer-card customer-card-wide" aria-labelledby="timeline-heading">
          <h2 id="timeline-heading">{t('customerDetail.timeline')}</h2>
          {timelineResult.kind === 'success' ? (
            timelineResult.items.length ? (
              <ul className="detail-list">
                {timelineResult.items.map((item) => (
                  <li key={`${item.kind}:${item.id}`}>
                    <strong>
                      <code>{item.action}</code>
                    </strong>
                    <span>{item.detail ?? t('customerDetail.recordedActivity')}</span>
                    <small>
                      {item.actorType
                        ? enumLabel(locale, 'actorType', item.actorType)
                        : t('customerDetail.historicalRecord')}{' '}
                      · {formatTimestamp(locale, item.occurredAt)}
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{t('customerDetail.noActivity')}</p>
            )
          ) : (
            <p className="muted">{t('customerDetail.timelineUnavailable')}</p>
          )}
        </section>
        <section className="customer-card customer-card-wide" aria-labelledby="duplicates-heading">
          <h2 id="duplicates-heading">{t('customerDetail.duplicates')}</h2>
          {customer.duplicateCandidates.length ? (
            <ul className="detail-list">
              {customer.duplicateCandidates.map((candidate) => (
                <li key={candidate.id}>
                  <a href={`/customers/${candidate.id}`}>{candidateName(locale, candidate)}</a>
                  <span>{candidate.companyName ?? t('customerDetail.individual')}</span>
                  <small>
                    {t('customerDetail.sharedContact', {
                      channels: candidate.matchedChannels
                        .map((channel) => enumLabel(locale, 'channel', channel))
                        .join(', '),
                    })}
                    <a href={`/customers/${customer.id}/merge/${candidate.id}`}>
                      {t('customerDetail.reviewMerge')}
                    </a>
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('customerDetail.noDuplicates')}</p>
          )}
        </section>
      </div>
    </main>
  );
}

type CustomerLoadResult =
  | { kind: 'success'; data: CustomerDetail }
  | { kind: 'not_found' }
  | { kind: 'error'; title: MessageKey; detail: string };

async function loadCustomer(locale: Locale, customerId: string): Promise<CustomerLoadResult> {
  const cookieStore = await cookies();
  const token = cookieStore.get('platform_access_token')?.value;
  const tenantId = cookieStore.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId)
    return {
      kind: 'error',
      title: 'customerDetail.signInTitle',
      detail: translate(locale, 'customerDetail.signInDetail'),
    };
  if (!baseUrl)
    return {
      kind: 'error',
      title: 'customerDetail.notConfiguredTitle',
      detail: translate(locale, 'customerDetail.notConfiguredDetail'),
    };
  try {
    const response = await fetch(
      new URL(`/v1/customers/${encodeURIComponent(customerId)}`, baseUrl),
      {
        headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
      },
    );
    if (response.status === 404) return { kind: 'not_found' };
    if (!response.ok)
      return {
        kind: 'error',
        title: 'customerDetail.loadFailedTitle',
        detail: translate(locale, 'customerDetail.apiReturned', { status: response.status }),
      };
    return { kind: 'success', data: (await response.json()) as CustomerDetail };
  } catch {
    return {
      kind: 'error',
      title: 'customerDetail.loadFailedTitle',
      detail: translate(locale, 'customerDetail.apiUnavailable'),
    };
  }
}

async function loadSegments(): Promise<
  { kind: 'success'; data: readonly CustomerSegment[] } | { kind: 'error' }
> {
  const cookieStore = await cookies();
  const token = cookieStore.get('platform_access_token')?.value;
  const tenantId = cookieStore.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/customers/segments', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    if (!response.ok) return { kind: 'error' };
    return { kind: 'success', data: (await response.json()) as CustomerSegment[] };
  } catch {
    return { kind: 'error' };
  }
}

async function loadTimeline(
  customerId: string,
): Promise<{ kind: 'success'; items: readonly CustomerTimelineItem[] } | { kind: 'error' }> {
  const cookieStore = await cookies();
  const token = cookieStore.get('platform_access_token')?.value;
  const tenantId = cookieStore.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(
      new URL(`/v1/customers/${encodeURIComponent(customerId)}/timeline`, baseUrl),
      { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId } },
    );
    if (!response.ok) return { kind: 'error' };
    return { kind: 'success', items: (await response.json()) as CustomerTimelineItem[] };
  } catch {
    return { kind: 'error' };
  }
}

function displayName(locale: Locale, customer: CustomerDetail): string {
  return (
    customer.displayName ??
    ([customer.firstName, customer.lastName].filter(Boolean).join(' ') ||
      translate(locale, 'customers.unnamed'))
  );
}

function candidateName(
  locale: Locale,
  customer: CustomerDetail['duplicateCandidates'][number],
): string {
  return (
    customer.displayName ??
    ([customer.firstName, customer.lastName].filter(Boolean).join(' ') ||
      translate(locale, 'customers.unnamed'))
  );
}

function formatTimestamp(locale: Locale, value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf())
    ? translate(locale, 'customerDetail.unknownTime')
    : formatDateTime(locale, parsed);
}
