import { getTranslations } from '../../../../i18n/server';
import { MergeRequestForm } from './merge-request-form';
export default async function MergeReviewPage({
  params,
}: {
  params: Promise<{ customerId: string; targetCustomerId: string }>;
}) {
  const { t } = await getTranslations();
  const { customerId, targetCustomerId } = await params;
  if (customerId === targetCustomerId)
    return (
      <main className="customers-page">
        <p className="form-error">{t('customerMerge.different')}</p>
      </main>
    );
  return (
    <main className="customers-page">
      <a className="back-link" href={`/customers/${customerId}`}>
        {t('customerMerge.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('customerMerge.eyebrow')}</p>
          <h1>{t('customerMerge.title')}</h1>
          <p>{t('customerMerge.intro')}</p>
        </div>
      </header>
      <section className="customer-card customer-card-wide">
        <dl className="detail-list definitions">
          <div>
            <dt>{t('customerMerge.source')}</dt>
            <dd>
              <bdi>{customerId}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t('customerMerge.target')}</dt>
            <dd>
              <bdi>{targetCustomerId}</bdi>
            </dd>
          </div>
        </dl>
        <p className="muted">{t('customerMerge.note')}</p>
      </section>
      <MergeRequestForm sourceCustomerId={customerId} targetCustomerId={targetCustomerId} />
    </main>
  );
}
