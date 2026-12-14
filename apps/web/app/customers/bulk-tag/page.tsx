import { cookies } from 'next/headers';
import type { Locale } from '../../i18n/locale';
import { translate } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { BulkTagForm } from './bulk-tag-form';

export const dynamic = 'force-dynamic';

interface Customer {
  id: string;
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}

interface Tag {
  id: string;
  name: string;
}

export default async function BulkTagPage() {
  const { locale, t } = await getTranslations();
  const result = await loadData(locale);
  return (
    <main className="customers-page">
      <a className="back-link" href="/customers">
        {t('customerDetail.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('customerDetail.eyebrow')}</p>
          <h1>{t('bulkTag.title')}</h1>
          <p>{t('bulkTag.intro')}</p>
        </div>
      </header>
      <section className="customer-card customer-card-wide">
        {result.kind === 'success' ? (
          <BulkTagForm customers={result.customers} tags={result.tags} />
        ) : (
          <p className="muted">{t('bulkTag.unavailable')}</p>
        )}
      </section>
    </main>
  );
}

async function loadData(
  locale: Locale,
): Promise<
  | { kind: 'success'; customers: readonly { id: string; name: string }[]; tags: readonly Tag[] }
  | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId };
  try {
    const [customersResponse, tagsResponse] = await Promise.all([
      fetch(new URL('/v1/customers?limit=100', baseUrl), { headers }),
      fetch(new URL('/v1/customers/tags', baseUrl), { headers }),
    ]);
    if (!customersResponse.ok || !tagsResponse.ok) return { kind: 'error' };
    const customers = (await customersResponse.json()) as { items?: Customer[] };
    const tags = (await tagsResponse.json()) as Tag[];
    if (!Array.isArray(customers.items) || !Array.isArray(tags)) return { kind: 'error' };
    return {
      kind: 'success',
      customers: customers.items.map((customer) => ({
        id: customer.id,
        name: customerName(locale, customer),
      })),
      tags,
    };
  } catch {
    return { kind: 'error' };
  }
}

function customerName(locale: Locale, customer: Customer): string {
  return (
    customer.displayName ??
    ([customer.firstName, customer.lastName].filter(Boolean).join(' ') ||
      customer.companyName ||
      translate(locale, 'customers.unnamed'))
  );
}
