import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import {
  enumParam,
  hasActiveFilters,
  listPageHref,
  safeOffset,
  searchParam,
  showingLabel,
  uuidParam,
} from '../list-page';
import { enumLabel } from '../i18n/enums';
import { formatDate, type Locale } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('customers.title')} | ${t('shell.brand')}` };
}

interface CustomerListItem {
  id: string;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  status: string;
  updatedAt: string;
  primaryContact: { channel: string; value: string } | null;
  tags: readonly string[];
}

interface CustomerResponse {
  items: readonly CustomerListItem[];
  total: number;
  limit: number;
  offset: number;
  nextOffset?: number;
}

interface FilterOption {
  id: string;
  name: string;
}

const STATUSES = ['ACTIVE', 'BLOCKED', 'ARCHIVED'] as const;
const PAGE_SIZE = 25;

interface CustomerFilters {
  search?: string | undefined;
  status?: string | undefined;
  tagId?: string | undefined;
  segmentId?: string | undefined;
}

interface CustomerPageProps {
  searchParams: Promise<{
    search?: string;
    status?: string;
    tagId?: string;
    segmentId?: string;
    offset?: string;
  }>;
}

export default async function CustomersPage({ searchParams }: CustomerPageProps) {
  const query = await searchParams;
  const filters: CustomerFilters = {
    search: searchParam(query.search) || undefined,
    status: enumParam(query.status, STATUSES),
    tagId: uuidParam(query.tagId),
    segmentId: uuidParam(query.segmentId),
  };
  const offset = safeOffset(query.offset);
  const { locale, t } = await getTranslations();
  const [result, tags, segments] = await Promise.all([
    loadCustomers(filters, offset),
    loadFilterOptions('/v1/customers/tags'),
    loadFilterOptions('/v1/customers/segments'),
  ]);
  const filtered = hasActiveFilters(filters);

  return (
    <main className="customers-page" aria-labelledby="customers-title">
      <header className="customers-header">
        <div>
          <p className="eyebrow">{t('customers.eyebrow')}</p>
          <h1 id="customers-title">{t('customers.title')}</h1>
          <p>{t('customers.intro')}</p>
        </div>
        <a className="action" href="/customers/new">
          {t('customers.create')}
        </a>
        <a className="action" href="/segments">
          {t('customers.segments')}
        </a>
        <a className="action" href="/customers/export">
          {t('customers.exportCsv')}
        </a>
        <a className="action" href="/customers/bulk-tag">
          {t('customers.bulkTag')}
        </a>
        <a className="action" href="/customers/import">
          {t('customers.importCsv')}
        </a>
      </header>

      <form className="list-filters" action="/customers" method="get" role="search">
        <label className="list-filters-search">
          {t('customers.searchLabel')}
          <input
            defaultValue={filters.search ?? ''}
            name="search"
            placeholder={t('customers.searchPlaceholder')}
            type="search"
          />
        </label>
        <label>
          {t('common.status')}
          <select defaultValue={filters.status ?? ''} name="status">
            <option value="">{t('common.all')}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {enumLabel(locale, 'customerStatus', status)}
              </option>
            ))}
          </select>
        </label>
        {tags.length ? (
          <label>
            {t('customers.tag')}
            <select defaultValue={filters.tagId ?? ''} name="tagId">
              <option value="">{t('common.all')}</option>
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {tag.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {segments.length ? (
          <label>
            {t('customers.segment')}
            <select defaultValue={filters.segmentId ?? ''} name="segmentId">
              <option value="">{t('common.all')}</option>
              {segments.map((segment) => (
                <option key={segment.id} value={segment.id}>
                  {segment.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button type="submit">{t('common.filter')}</button>
        {filtered ? (
          <a className="list-filters-clear" href="/customers">
            {t('common.clear')}
          </a>
        ) : null}
      </form>

      <CustomerResults result={result} filters={filters} offset={offset} locale={locale} t={t} />
    </main>
  );
}

function CustomerResults({
  result,
  filters,
  offset,
  locale,
  t,
}: {
  result: CustomerLoadResult;
  filters: CustomerFilters;
  offset: number;
  locale: Locale;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  const filtered = hasActiveFilters(filters);
  if (result.kind === 'authentication_required') {
    return (
      <StatePanel
        title={t('customers.signInTitle')}
        detail={t('customers.signInDescription')}
        t={t}
      />
    );
  }
  if (result.kind === 'configuration_error') {
    return (
      <StatePanel
        title={t('customers.notConfiguredTitle')}
        detail={t('customers.notConfiguredDescription')}
        t={t}
      />
    );
  }
  if (result.kind === 'error') {
    return (
      <StatePanel
        title={t('customers.loadFailedTitle')}
        detail={t(result.detail, result.detailParams)}
        retry
        t={t}
      />
    );
  }
  if (result.data.items.length === 0) {
    return (
      <StatePanel
        title={filtered ? t('customers.emptyFilteredTitle') : t('customers.emptyTitle')}
        detail={
          filtered ? t('customers.emptyFilteredDescription') : t('customers.emptyDescription')
        }
        t={t}
      />
    );
  }
  return (
    <>
      <p className="list-count">
        {showingLabel(result.data.offset, result.data.items.length, result.data.total, locale)}
      </p>
      <section className="customer-table-wrap" aria-label={t('customers.results')}>
        <table className="customer-table">
          <thead>
            <tr>
              <th scope="col">{t('customers.column.customer')}</th>
              <th scope="col">{t('customers.column.contact')}</th>
              <th scope="col">{t('customers.column.tags')}</th>
              <th scope="col">{t('customers.column.status')}</th>
              <th scope="col">{t('customers.column.updated')}</th>
            </tr>
          </thead>
          <tbody>
            {result.data.items.map((customer) => (
              <tr key={customer.id}>
                <td data-label={t('customers.column.customer')}>
                  <a href={`/customers/${customer.id}`}>
                    {customerName(customer, t('customers.unnamed'))}
                  </a>
                  {customer.companyName ? <div>{customer.companyName}</div> : null}
                </td>
                <td data-label={t('customers.column.contact')}>
                  {customer.primaryContact ? (
                    <span dir="ltr">
                      <bdi>{customer.primaryContact.value}</bdi>
                    </span>
                  ) : (
                    '—'
                  )}
                </td>
                <td data-label={t('customers.column.tags')}>
                  {customer.tags.length ? customer.tags.join(', ') : '—'}
                </td>
                <td data-label={t('customers.column.status')}>
                  <span className="status-pill">
                    {enumLabel(locale, 'customerStatus', customer.status)}
                  </span>
                </td>
                <td data-label={t('customers.column.updated')}>
                  {formatDate(locale, customer.updatedAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <nav className="customer-pagination" aria-label={t('customers.pagination')}>
          {offset > 0 ? (
            <a href={listPageHref('/customers', filters, Math.max(0, offset - PAGE_SIZE))}>
              {t('common.previous')}
            </a>
          ) : (
            <span />
          )}
          {result.data.nextOffset !== undefined ? (
            <a href={listPageHref('/customers', filters, result.data.nextOffset)}>
              {t('common.next')}
            </a>
          ) : (
            <span />
          )}
        </nav>
      </section>
    </>
  );
}

function StatePanel({
  title,
  detail,
  retry = false,
  t,
}: {
  title: string;
  detail: string;
  retry?: boolean;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  return (
    <section className="state-panel customer-state" aria-live="polite">
      <h2>{title}</h2>
      <p>{detail}</p>
      {retry ? (
        <a className="action" href="/customers">
          {t('common.tryAgain')}
        </a>
      ) : null}
    </section>
  );
}

type CustomerLoadResult =
  | { kind: 'success'; data: CustomerResponse }
  | { kind: 'authentication_required' }
  | { kind: 'configuration_error' }
  | {
      kind: 'error';
      detail: Extract<MessageKey, 'customers.error.apiReturned' | 'customers.error.unavailable'>;
      detailParams?: { status: number };
    };

async function loadFilterOptions(path: string): Promise<FilterOption[]> {
  const cookieStore = await cookies();
  const token = cookieStore.get('platform_access_token')?.value;
  const tenantId = cookieStore.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return [];
  try {
    const response = await fetch(new URL(path, baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    // Tag/segment options are permission-gated; hide the filter without it.
    return response.ok ? ((await response.json()) as FilterOption[]) : [];
  } catch {
    return [];
  }
}

async function loadCustomers(
  filters: CustomerFilters,
  offset: number,
): Promise<CustomerLoadResult> {
  const cookieStore = await cookies();
  const token = cookieStore.get('platform_access_token')?.value;
  const tenantId = cookieStore.get('platform_tenant_id')?.value;
  if (!token || !tenantId) return { kind: 'authentication_required' };
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!baseUrl) return { kind: 'configuration_error' };
  const url = new URL('/v1/customers', baseUrl);
  url.searchParams.set('limit', String(PAGE_SIZE));
  if (filters.search) url.searchParams.set('search', filters.search);
  if (filters.status) url.searchParams.set('status', filters.status);
  if (filters.tagId) url.searchParams.set('tagId', filters.tagId);
  if (filters.segmentId) url.searchParams.set('segmentId', filters.segmentId);
  if (offset) url.searchParams.set('offset', String(offset));
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    if (response.status === 401 || response.status === 403)
      return { kind: 'authentication_required' };
    if (!response.ok)
      return {
        kind: 'error',
        detail: 'customers.error.apiReturned',
        detailParams: { status: response.status },
      };
    return { kind: 'success', data: (await response.json()) as CustomerResponse };
  } catch {
    return { kind: 'error', detail: 'customers.error.unavailable' };
  }
}

function customerName(customer: CustomerListItem, fallback: string): string {
  return (
    customer.displayName ??
    ([customer.firstName, customer.lastName].filter(Boolean).join(' ') || fallback)
  );
}
