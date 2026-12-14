'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { LocaleProvider } from './i18n/client';
import { LanguageToggle } from './i18n/language-toggle';
import type { Locale } from './i18n/locale';
import { translate, type MessageKey } from './i18n/messages';

/*
 * Grouped by the job the person is doing (docs/UI_UX.md navigation model),
 * only routes that exist today. No placeholder links.
 */
const NAV_GROUPS = [
  {
    label: 'shell.nav.operate',
    items: [
      ['/inbox', 'shell.nav.inbox'],
      ['/customers', 'shell.nav.customers'],
      ['/orders', 'shell.nav.orders'],
      ['/shipping', 'shell.nav.shipping'],
      ['/returns', 'shell.nav.returns'],
      ['/recovery', 'shell.nav.recovery'],
      ['/tickets', 'shell.nav.tickets'],
    ],
  },
  {
    label: 'shell.nav.grow',
    items: [
      ['/sales', 'shell.nav.sales'],
      ['/campaigns', 'shell.nav.campaigns'],
      ['/automations', 'shell.nav.automations'],
      ['/segments', 'shell.nav.segments'],
    ],
  },
  {
    label: 'shell.nav.platform',
    items: [
      ['/approvals', 'shell.nav.approvals'],
      ['/integrations', 'shell.nav.integrations'],
      ['/knowledge', 'shell.nav.knowledge'],
      ['/operators', 'shell.nav.operators'],
      ['/custom-data', 'shell.nav.customData'],
      ['/analytics', 'shell.nav.analytics'],
      ['/billing', 'shell.nav.billing'],
      ['/developers', 'shell.nav.developers'],
    ],
  },
  {
    label: 'shell.nav.settings',
    items: [
      ['/team', 'shell.nav.team'],
      ['/settings', 'shell.nav.organization'],
      ['/organizations', 'shell.nav.organizations'],
      ['/onboarding', 'shell.nav.setup'],
      ['/configuration', 'shell.nav.setupVersions'],
    ],
  },
] as const;

export function AppShell({
  locale,
  signedIn,
  organizationName,
  userLabel,
  showAdmin = false,
  showGovernance = false,
  children,
}: {
  locale: Locale;
  signedIn: boolean;
  organizationName: string | null;
  userLabel: string | null;
  /** Admin Control Center link, only with admin.settings.read. */
  showAdmin?: boolean;
  /** Data Governance link, only with governance.read. */
  showGovernance?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const navGroups = NAV_GROUPS.map((group) => {
    if (group.label !== 'shell.nav.platform') return group;
    type NavHref = (typeof NAV_GROUPS)[number]['items'][number][0] | '/admin' | '/governance';
    const items: (readonly [NavHref, MessageKey])[] = [...group.items];
    if (showGovernance) items.push(['/governance', 'shell.nav.governance'] as const);
    if (showAdmin) items.push(['/admin', 'shell.nav.admin'] as const);
    return { ...group, items };
  });
  const t = (key: MessageKey) => translate(locale, key);
  return (
    <LocaleProvider locale={locale}>
      <div className="app-shell" data-signed-in={signedIn || undefined}>
        <a className="app-shell__skip" href="#main-content">
          {t('shell.skipToContent')}
        </a>
        <header className="app-shell__header">
          <Link className="app-shell__brand" href="/">
            {t('shell.brand')}
          </Link>
          {organizationName ? (
            <Link
              className="app-shell__org"
              href="/organizations"
              title={t('shell.switchOrganization')}
            >
              <bdi>{organizationName}</bdi>
            </Link>
          ) : null}
          <div className="app-shell__header-end">
            <LanguageToggle />
            {userLabel ? (
              <span className="app-shell__user">
                <bdi>{userLabel}</bdi>
              </span>
            ) : null}
            {signedIn ? (
              <a className="ds-button ds-button--secondary" href="/auth/logout">
                {t('common.signOut')}
              </a>
            ) : (
              <a className="ds-button ds-button--primary" href="/auth/login">
                {t('common.signIn')}
              </a>
            )}
          </div>
        </header>
        {signedIn ? (
          <nav aria-label={t('shell.primaryNav')} className="app-shell__nav">
            {navGroups.map((group) => (
              <div className="app-shell__group" key={group.label}>
                <h2 className="app-shell__group-label">{t(group.label)}</h2>
                <ul className="app-shell__list">
                  {group.items.map(([href, label]) => {
                    const current = pathname === href || pathname.startsWith(`${href}/`);
                    return (
                      <li key={href}>
                        <Link
                          aria-current={current ? 'page' : undefined}
                          className="app-shell__link"
                          data-current={current || undefined}
                          href={href}
                        >
                          {t(label)}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
        ) : null}
        <div className="app-shell__content" id="main-content" tabIndex={-1}>
          {children}
        </div>
      </div>
    </LocaleProvider>
  );
}
