import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function GovernanceLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('governance.loadingTitle')}>
      <EmptyState
        title={t('governance.loadingTitle')}
        description={t('governance.loadingDescription')}
      />
    </PageShell>
  );
}
