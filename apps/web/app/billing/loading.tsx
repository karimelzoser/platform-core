import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function BillingLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('billing.loadingTitle')}>
      <EmptyState title={t('billing.loadingTitle')} description={t('billing.loadingDescription')} />
    </PageShell>
  );
}
