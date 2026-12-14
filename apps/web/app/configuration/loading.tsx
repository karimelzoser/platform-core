import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function ConfigurationLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('configuration.loadingTitle')}>
      <EmptyState
        title={t('configuration.loadingTitle')}
        description={t('configuration.loadingDescription')}
      />
    </PageShell>
  );
}
