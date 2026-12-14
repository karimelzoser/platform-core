import { getTranslations } from '../../i18n/server';
import { ImportForm } from './import-form';

export default async function ImportPage() {
  const { t } = await getTranslations();
  return (
    <main className="customers-page">
      <a className="back-link" href="/customers">
        {t('customerDetail.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('customerDetail.eyebrow')}</p>
          <h1>{t('customerImport.title')}</h1>
          <p>{t('customerImport.intro')}</p>
        </div>
      </header>
      <section className="customer-card customer-card-wide">
        <ImportForm />
      </section>
    </main>
  );
}
