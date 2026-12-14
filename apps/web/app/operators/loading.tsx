import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function OperatorsLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('operators.loadingTitle')}>
      <EmptyState
        title={t('operators.loadingTitle')}
        description={t('operators.loadingDescription')}
      />
    </PageShell>
  );
}
