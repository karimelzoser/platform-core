import type { Metadata } from 'next';
import { getTranslations } from '../../i18n/server';
import { CustomerForm } from './customer-form';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: t('customerNew.metaTitle') };
}

export default async function NewCustomerPage() {
  const { t } = await getTranslations();
  return (
    <main className="customers-page" aria-labelledby="create-customer-title">
      <a className="back-link" href="/customers">
        {t('customerDetail.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('customerDetail.eyebrow')}</p>
          <h1 id="create-customer-title">{t('customers.create')}</h1>
          <p>{t('customerNew.intro')}</p>
        </div>
      </header>
      <CustomerForm />
    </main>
  );
}
