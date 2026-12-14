import Link from 'next/link';
import type { MessageKey } from './i18n/messages';
import { getTranslations } from './i18n/server';

const primarySurfaces: readonly (readonly [string, MessageKey])[] = [
  ['inbox', 'shell.nav.inbox'],
  ['customers', 'shell.nav.customers'],
  ['orders', 'shell.nav.orders'],
  ['shipping', 'shell.nav.shipping'],
  ['returns', 'shell.nav.returns'],
  ['recovery', 'shell.nav.recovery'],
  ['tickets', 'shell.nav.tickets'],
  ['sales', 'shell.nav.sales'],
  ['campaigns', 'shell.nav.campaigns'],
  ['approvals', 'shell.nav.approvals'],
  ['team', 'shell.nav.team'],
  ['settings', 'shell.nav.organization'],
] as const;

interface PageProps {
  searchParams: Promise<{ auth_error?: string }>;
}

export default async function HomePage({ searchParams }: PageProps) {
  const { auth_error: authError } = await searchParams;
  const { t } = await getTranslations();
  const authErrorKey: MessageKey =
    authError === 'provider'
      ? 'home.authError.provider'
      : authError === 'state'
        ? 'home.authError.state'
        : authError === 'exchange'
          ? 'home.authError.exchange'
          : 'home.authError.generic';
  return (
    <main className="landing">
      <p className="eyebrow">{t('home.eyebrow')}</p>
      <h1>{t('home.title')}</h1>
      <p className="intro">{t('home.intro')}</p>
      {authError ? (
        <p role="alert" className="identity-notice">
          {t(authErrorKey)}
        </p>
      ) : null}
      <div className="identity-role-list">
        <Link className="ds-button ds-button--primary" href="/auth/login" prefetch={false}>
          {t('common.signIn')}
        </Link>
        <Link className="ds-button ds-button--secondary" href="/organizations" prefetch={false}>
          {t('home.organizations')}
        </Link>
      </div>
      <nav aria-label={t('home.primaryOperations')} className="surface-grid">
        {primarySurfaces.map(([slug, label]) => (
          <Link className="surface-link" href={`/${slug}`} key={slug} prefetch={false}>
            {t(label)}
          </Link>
        ))}
      </nav>
    </main>
  );
}
