import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function CampaignsLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('campaigns.loadingTitle')}>
      <EmptyState
        title={t('campaigns.loadingTitle')}
        description={t('campaigns.loadingDescription')}
      />
    </PageShell>
  );
}
