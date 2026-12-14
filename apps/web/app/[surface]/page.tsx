import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from '../i18n/server';
import type { MessageKey } from '../i18n/messages';

const surfaces = {
  inbox: 'surface.name.inbox',
  customers: 'surface.name.customers',
  tickets: 'surface.name.tickets',
  orders: 'surface.name.orders',
  confirmation: 'surface.name.confirmation',
  shipping: 'surface.name.shipping',
  recovery: 'surface.name.recovery',
  returns: 'surface.name.returns',
  sales: 'surface.name.sales',
  campaigns: 'surface.name.campaigns',
  operators: 'surface.name.operators',
  approvals: 'surface.name.approvals',
  integrations: 'surface.name.integrations',
  knowledge: 'surface.name.knowledge',
  analytics: 'surface.name.analytics',
  billing: 'surface.name.billing',
  developer: 'surface.name.developer',
  team: 'surface.name.team',
  settings: 'surface.name.settings',
  onboarding: 'surface.name.onboarding',
} as const satisfies Record<string, MessageKey>;

type Surface = keyof typeof surfaces;

function isSurface(value: string): value is Surface {
  return value in surfaces;
}

export default async function SurfacePage({ params }: { params: Promise<{ surface: string }> }) {
  const { surface } = await params;
  if (!isSurface(surface)) notFound();
  const { t } = await getTranslations();
  return (
    <main className="workspace" aria-labelledby="surface-title">
      <header className="workspace-header">
        <Link href="/" className="brand">
          {t('shell.brand')}
        </Link>
        <span aria-hidden="true">/</span>
        <span>{t(surfaces[surface])}</span>
      </header>
      <section className="state-panel">
        <p className="eyebrow">{t('home.eyebrow')}</p>
        <h1 id="surface-title">{t(surfaces[surface])}</h1>
        <p>{t('surface.notAvailable')}</p>
        <Link className="action" href="/">
          {t('surface.backToWorkspace')}
        </Link>
      </section>
    </main>
  );
}
