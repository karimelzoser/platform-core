import { cookies } from 'next/headers';
import { enumLabel } from '../i18n/enums';
import { translatePlural } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  CreateDynamicSegmentForm,
  CreateSegmentForm,
  EvaluateDynamicSegmentForm,
} from './create-segment-form';

export const dynamic = 'force-dynamic';

interface Segment {
  id: string;
  name: string;
  description: string | null;
  mode: 'STATIC' | 'DYNAMIC';
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  memberCount: number;
}

interface SessionAccess {
  permissions: string[];
}

export default async function SegmentsPage() {
  const { locale, t } = await getTranslations();
  const [result, access] = await Promise.all([loadSegments(), loadAccess()]);
  const canManageSegments =
    access.kind === 'success' && access.access.permissions.includes('crm.segments.manage');
  return (
    <main className="customers-page">
      <header className="customers-header">
        <div>
          <p className="eyebrow">{t('customerDetail.eyebrow')}</p>
          <h1>{t('segments.title')}</h1>
          <p>{t('segments.intro')}</p>
        </div>
      </header>
      <div className="customer-detail-grid">
        <section className="customer-card" aria-labelledby="create-segment-heading">
          <h2 id="create-segment-heading">{t('segments.createStatic')}</h2>
          <CreateSegmentForm />
        </section>
        <section className="customer-card" aria-labelledby="create-dynamic-segment-heading">
          <h2 id="create-dynamic-segment-heading">{t('segments.createDynamic')}</h2>
          <CreateDynamicSegmentForm />
        </section>
        <section className="customer-card" aria-labelledby="segment-list-heading">
          <h2 id="segment-list-heading">{t('segments.listTitle')}</h2>
          {result.kind === 'success' ? (
            result.items.length ? (
              <ul className="detail-list">
                {result.items.map((segment) => (
                  <li key={segment.id}>
                    <strong>{segment.name}</strong>
                    <span>{segment.description ?? t('segments.noDescription')}</span>
                    <small>
                      {enumLabel(locale, 'segmentMode', segment.mode)} ·{' '}
                      {enumLabel(locale, 'segmentStatus', segment.status)} ·{' '}
                      {translatePlural(locale, 'segments.members', segment.memberCount)}
                    </small>
                    {canManageSegments &&
                    segment.mode === 'DYNAMIC' &&
                    segment.status === 'ACTIVE' ? (
                      <EvaluateDynamicSegmentForm segmentId={segment.id} />
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{t('segments.empty')}</p>
            )
          ) : (
            <p className="muted">{t('segments.unavailable')}</p>
          )}
        </section>
      </div>
    </main>
  );
}

async function loadAccess(): Promise<
  { kind: 'success'; access: SessionAccess } | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/session', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', access: (await response.json()) as SessionAccess }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function loadSegments(): Promise<
  { kind: 'success'; items: readonly Segment[] } | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/customers/segments', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    if (!response.ok) return { kind: 'error' };
    return { kind: 'success', items: (await response.json()) as Segment[] };
  } catch {
    return { kind: 'error' };
  }
}
