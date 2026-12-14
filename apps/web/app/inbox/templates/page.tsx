import { cookies } from 'next/headers';
import { enumLabel } from '../../i18n/enums';
import type { Locale } from '../../i18n/locale';
import { translate } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { TemplateForm } from './template-form';

export const dynamic = 'force-dynamic';

interface Template {
  id: string;
  name: string;
  locale: string;
  channel: string | null;
  body: string;
}

export default async function TemplatesPage() {
  const { locale, t } = await getTranslations();
  const result = await loadTemplates(locale);
  return (
    <main className="customers-page">
      <a className="back-link" href="/inbox">
        {t('conversation.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('inbox.eyebrow')}</p>
          <h1>{t('templates.title')}</h1>
          <p>{t('templates.intro')}</p>
        </div>
      </header>
      <TemplateForm />
      {result.kind === 'success' ? (
        result.items.length ? (
          <section className="customer-card customer-card-wide">
            <ul className="detail-list">
              {result.items.map((template) => (
                <li key={template.id}>
                  <strong>{template.name}</strong>
                  <span>{template.body}</span>
                  <small>
                    {template.locale.toUpperCase()}
                    {template.channel ? ` · ${enumLabel(locale, 'channel', template.channel)}` : ''}
                  </small>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <section className="state-panel customer-state">
            <h2>{t('templates.emptyTitle')}</h2>
            <p>{t('templates.emptyDescription')}</p>
          </section>
        )
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('templates.unavailable')}</h2>
          <p>{result.detail}</p>
        </section>
      )}
    </main>
  );
}

async function loadTemplates(
  locale: Locale,
): Promise<{ kind: 'success'; items: Template[] } | { kind: 'error'; detail: string }> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { kind: 'error', detail: translate(locale, 'conversation.error.signIn') };
  try {
    const response = await fetch(new URL('/v1/conversations/templates', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', items: (await response.json()) as Template[] }
      : { kind: 'error', detail: translate(locale, 'templates.error.loadFailed') };
  } catch {
    return { kind: 'error', detail: translate(locale, 'templates.error.unavailable') };
  }
}
