import { getTranslations } from '../i18n/server';
import { EmptyState, PageShell } from '../ui-primitives';

export default async function AdminLoading() {
  const { t } = await getTranslations();
  return (
    <PageShell aria-busy="true" aria-label={t('admin.loadingTitle')}>
      <EmptyState title={t('admin.loadingTitle')} description={t('admin.loadingDescription')} />
    </PageShell>
  );
}
