import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function CustomDataLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('customData.loadingTitle')}>
      <EmptyState
        title={t('customData.loadingTitle')}
        description={t('customData.loadingDescription')}
      />
    </PageShell>
  );
}
