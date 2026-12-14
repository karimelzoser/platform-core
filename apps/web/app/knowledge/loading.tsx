import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function KnowledgeLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('knowledge.loadingTitle')}>
      <EmptyState
        title={t('knowledge.loadingTitle')}
        description={t('knowledge.loadingDescription')}
      />
    </PageShell>
  );
}
