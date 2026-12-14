import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function AnalyticsLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('analytics.loading')}>
      <EmptyState title={t('analytics.loading')} description={t('analytics.loadingDescription')} />
    </PageShell>
  );
}
