import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function DevelopersLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('developers.loadingTitle')}>
      <EmptyState
        title={t('developers.loadingTitle')}
        description={t('developers.loadingDescription')}
      />
    </PageShell>
  );
}
