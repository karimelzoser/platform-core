import type { Metadata } from 'next';
import type { MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { createOrganization } from '../../onboarding/actions';
import { PageHeader, PageShell, Stack, SurfaceCard } from '../../ui-primitives';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: t('organizations.new.metaTitle') };
}

const MESSAGE_KEYS: Record<string, MessageKey> = {
  name_slug_required: 'organizations.new.message.nameSlugRequired',
  sign_in: 'organizations.new.message.signIn',
  not_configured: 'organizations.new.message.notConfigured',
  waiting_approval: 'organizations.new.message.waitingApproval',
  failed: 'organizations.new.message.failed',
};

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function CreateOrganizationPage({ searchParams }: PageProps) {
  const { t } = await getTranslations();
  const { message } = await searchParams;
  const messageKey = message ? MESSAGE_KEYS[message] : undefined;
  return (
    <PageShell aria-labelledby="create-organization-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('organizations.new.eyebrow')}
          title={<span id="create-organization-title">{t('organizations.new.title')}</span>}
          description={t('organizations.new.description')}
          actions={
            <a className="ds-button ds-button--secondary" href="/organizations">
              {t('organizations.new.back')}
            </a>
          }
        />
        {messageKey ? (
          <div className="identity-notice" role="status">
            {t(messageKey)}
          </div>
        ) : null}
        <SurfaceCard>
          <form action={createOrganization} className="identity-form">
            <div className="identity-field">
              <label htmlFor="organization-name">{t('organizations.new.name')}</label>
              <input
                id="organization-name"
                name="name"
                required
                maxLength={200}
                autoComplete="organization"
              />
            </div>
            <div className="identity-field">
              <label htmlFor="organization-slug">{t('organizations.new.slug')}</label>
              <input
                id="organization-slug"
                name="slug"
                required
                pattern="[a-z0-9][a-z0-9-]{1,62}"
                placeholder="acme-egypt"
              />
              <small>{t('organizations.new.slugHint')}</small>
            </div>
            <div className="identity-form-grid">
              <div className="identity-field">
                <label htmlFor="organization-locale">
                  {t('organizations.new.defaultLanguage')}
                </label>
                <select id="organization-locale" name="locale" defaultValue="en">
                  <option value="en">English</option>
                  <option value="ar">العربية</option>
                </select>
              </div>
              <div className="identity-field">
                <label htmlFor="organization-timezone">{t('organizations.new.timezone')}</label>
                <select id="organization-timezone" name="timezone" defaultValue="Africa/Cairo">
                  {[
                    'Africa/Cairo',
                    'Asia/Riyadh',
                    'Asia/Dubai',
                    'Asia/Kuwait',
                    'Asia/Qatar',
                    'UTC',
                  ].map((timezone) => (
                    <option key={timezone} value={timezone}>
                      {timezone}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="identity-callout">{t('organizations.new.ownerNote')}</div>
            <button className="ds-button ds-button--primary" type="submit">
              {t('organizations.create')}
            </button>
          </form>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
