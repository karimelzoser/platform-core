import { getTranslations } from '../i18n/server';

interface PreviewLoginPageProps {
  searchParams: Promise<{ error?: string }>;
}

export default async function PreviewLoginPage({ searchParams }: PreviewLoginPageProps) {
  const { error } = await searchParams;
  const { t } = await getTranslations();
  const errorMessage = displayError(error, t);
  return (
    <main className="workspace">
      <section className="state-panel">
        <p className="eyebrow">{t('previewLogin.eyebrow')}</p>
        <h1>{t('common.signIn')}</h1>
        <p>{t('previewLogin.description')}</p>
        <form action="/preview-login/session" className="customer-form" method="post">
          <label>
            {t('previewLogin.username')}
            <input name="username" autoComplete="username" required />
          </label>
          <label>
            {t('previewLogin.password')}
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
          {errorMessage ? (
            <p className="form-error" role="alert">
              {errorMessage}
            </p>
          ) : null}
          <button className="action" type="submit">
            {t('common.signIn')}
          </button>
        </form>
      </section>
    </main>
  );
}

function displayError(
  error: string | undefined,
  t: Awaited<ReturnType<typeof getTranslations>>['t'],
): string | undefined {
  if (error === 'invalid_credentials') return t('previewLogin.error.invalidCredentials');
  if (error === 'keycloak_unavailable') return t('previewLogin.error.unavailable');
  if (error === 'misconfigured') return t('previewLogin.error.notConfigured');
  return undefined;
}
