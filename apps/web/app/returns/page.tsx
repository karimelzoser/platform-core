import type { Metadata } from 'next';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatNumber } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  EmptyState,
  MetricCard,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { ApprovalActionForm } from '../approval-action-form';
import { saveReturnPolicy } from './actions';
import { platformRequest } from './platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('returns.title')} | ${t('shell.brand')}` };
}

const MESSAGE_KEYS: Record<string, MessageKey> = {
  created: 'returns.done.created',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};
export const dynamic = 'force-dynamic';

interface ReturnListItem {
  id: string;
  storeId: string;
  orderId: string;
  customerId: string | null;
  kind: 'RETURN' | 'EXCHANGE';
  status: string;
  reasonCode: string;
  requestedAt: string;
  updatedAt: string;
}

interface StoreList {
  items: readonly {
    id: string;
    name: string;
    status: string;
    defaultCurrency: string;
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function ReturnsPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [returns, stores] = await Promise.all([
    platformRequest<ReturnListItem[]>('/v1/returns'),
    platformRequest<StoreList>('/v1/commerce/stores'),
  ]);
  const failure = firstFailure(returns, stores);
  if (failure) {
    return (
      <PageShell>
        <EmptyState title={t('returns.unavailableTitle')} description={t(failure)} />
      </PageShell>
    );
  }
  if (returns.kind !== 'success' || stores.kind !== 'success') return null;

  const open = returns.data.filter(
    (item) => !['RESOLVED', 'REJECTED', 'CANCELLED'].includes(item.status),
  );
  const awaitingInspection = returns.data.filter((item) =>
    ['APPROVED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING'].includes(item.status),
  );
  const exchanges = returns.data.filter((item) => item.kind === 'EXCHANGE');

  return (
    <PageShell aria-labelledby="returns-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('returns.eyebrow')}
          title={<span id="returns-title">{t('returns.heading')}</span>}
          description={t('returns.intro')}
          actions={
            <a className="ds-button ds-button--primary" href="/returns/new">
              {t('returns.create')}
            </a>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard label={t('returns.metric.open')} value={formatNumber(locale, open.length)} />
          <MetricCard
            label={t('returns.metric.inspection')}
            value={formatNumber(locale, awaitingInspection.length)}
          />
          <MetricCard
            label={t('returns.metric.exchanges')}
            value={formatNumber(locale, exchanges.length)}
          />
          <MetricCard
            label={t('returns.metric.stores')}
            value={formatNumber(locale, stores.data.items.length)}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('common.policyEyebrow')}</p>
                <h2>{t('returns.policyHeading')}</h2>
              </div>
              <StatusBadge tone="warning">{t('common.highRiskChange')}</StatusBadge>
            </div>
            {stores.data.items.length ? (
              <ApprovalActionForm
                action={saveReturnPolicy}
                approvalAction="returns.policy.upsert"
                resourceId="return-policy"
                className="identity-form"
                submitLabel={t('returns.savePolicy')}
                finishLabel={t('returns.savePolicyNow')}
                submitClassName="ds-button ds-button--secondary"
              >
                <div className="identity-form-grid">
                  <div className="identity-field">
                    <label htmlFor="return-policy-store">{t('common.store')}</label>
                    <select id="return-policy-store" name="storeId" required defaultValue="">
                      <option value="" disabled>
                        {t('returns.selectStore')}
                      </option>
                      {stores.data.items.map((store) => (
                        <option key={store.id} value={store.id}>
                          {store.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="return-policy-name">{t('common.policyName')}</label>
                    <input
                      id="return-policy-name"
                      name="name"
                      required
                      defaultValue={t('returns.standardPolicy')}
                    />
                  </div>
                  <div className="identity-field">
                    <label htmlFor="return-window">{t('returns.windowDays')}</label>
                    <input
                      id="return-window"
                      name="returnWindowDays"
                      type="number"
                      min="0"
                      max="365"
                      defaultValue="14"
                      required
                    />
                  </div>
                </div>
                <div className="identity-role-list">
                  <label>
                    <input name="requireInspection" type="checkbox" defaultChecked />{' '}
                    {t('returns.requireInspection')}
                  </label>
                  <label>
                    <input name="allowExchange" type="checkbox" defaultChecked />{' '}
                    {t('returns.allowExchanges')}
                  </label>
                  <label>
                    <input name="allowStoreCredit" type="checkbox" defaultChecked />{' '}
                    {t('returns.allowStoreCredit')}
                  </label>
                </div>
              </ApprovalActionForm>
            ) : (
              <EmptyState
                title={t('common.noStoresTitle')}
                description={t('returns.noStoresDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('common.queueEyebrow')}</p>
                <h2>{t('returns.queueHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('common.tenantScoped')}</StatusBadge>
            </div>
            {returns.data.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table">
                  <thead>
                    <tr>
                      <th>{t('common.type')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('common.reason')}</th>
                      <th>{t('common.order')}</th>
                      <th>{t('common.requested')}</th>
                      <th>{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {returns.data.map((item) => (
                      <tr key={item.id}>
                        <td data-label={t('common.type')}>
                          {enumLabel(locale, 'returnKind', item.kind)}
                        </td>
                        <td data-label={t('common.status')}>
                          <StatusBadge tone={statusTone(item.status)}>
                            {enumLabel(locale, 'returnStatus', item.status)}
                          </StatusBadge>
                        </td>
                        <td data-label={t('common.reason')}>
                          <code>{item.reasonCode}</code>
                        </td>
                        <td data-label={t('common.order')}>
                          <code>{shortId(item.orderId)}</code>
                        </td>
                        <td data-label={t('common.requested')}>
                          {formatDateTime(locale, item.requestedAt)}
                        </td>
                        <td data-label={t('common.action')}>
                          <a
                            className="ds-button ds-button--secondary"
                            href={`/returns/${encodeURIComponent(item.id)}`}
                          >
                            {t('common.open')}
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('returns.noRequestsTitle')}
                description={t('returns.noRequestsDescription')}
                action={
                  <a className="ds-button ds-button--primary" href="/returns/new">
                    {t('returns.createFirst')}
                  </a>
                }
              />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function firstFailure(...results: Array<{ kind: string }>): MessageKey | undefined {
  const failed = results.find((result) => result.kind !== 'success');
  if (!failed) return undefined;
  if (failed.kind === 'authentication_required') return 'common.message.signIn';
  if (failed.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'returns.unavailableDescription';
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'RESOLVED') return 'success';
  if (['REJECTED', 'CANCELLED', 'FAILED'].includes(status)) return 'danger';
  if (['REQUESTED', 'APPROVED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING'].includes(status))
    return 'warning';
  return 'neutral';
}

function shortId(value: string) {
  return `${value.slice(0, 8)}…`;
}
