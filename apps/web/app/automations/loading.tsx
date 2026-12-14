import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function AutomationsLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('automations.loadingTitle')}>
      <EmptyState
        title={t('automations.loadingTitle')}
        description={t('automations.loadingDescription')}
      />
    </PageShell>
  );
}
