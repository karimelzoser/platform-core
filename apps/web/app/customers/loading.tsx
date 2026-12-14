import { getTranslations } from '../i18n/server';

export default async function CustomersLoading() {
  const { t } = await getTranslations();
  return (
    <main className="customers-page" aria-busy="true" aria-label={t('customers.loading')}>
      <div className="customer-skeleton heading" />
      <div className="customer-skeleton search" />
      <div className="customer-skeleton table" />
    </main>
  );
}
