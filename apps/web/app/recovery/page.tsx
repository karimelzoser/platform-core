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
import {
  detectRecoveryOpportunity,
  expireRecoveryOpportunities,
  saveRecoveryPolicy,
} from './actions';
import { platformRequest } from './platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('recovery.title')} | ${t('shell.brand')}` };
}

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  detected: 'recovery.done.detected',
  expired: 'recovery.done.expired',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};
export const dynamic = 'force-dynamic';

interface RecoveryListItem {
  id: string;
  storeId: string;
  sourceOrderId: string;
  orderNumber: string;
  customerId: string;
  customerName: string;
  status: string;
  potentialValueMinor: number;
  currency: string;
  attemptCount: number;
  eligibleAt: string;
  expiresAt: string;
  recoveredOrderId: string | null;
  recoveredAt: string | null;
  recoveredValueMinor: number | null;
}

interface RecoveryPolicy {
  id: string;
  storeId: string;
  name: string;
  status: string;
  abandonmentDelayMinutes: number;
  opportunityTtlHours: number;
  maxAttempts: number;
  cooldownMinutes: number;
  attributionWindowHours: number;
  channels: readonly string[];
  maxOfferPercentBasisPoints: number;
  maxOfferAmountMinor: number;
}

interface StoreList {
  items: readonly { id: string; name: string; status: string; defaultCurrency: string }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function RecoveryPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [opportunities, policies, stores] = await Promise.all([
    platformRequest<RecoveryListItem[]>('/v1/recovery'),
    platformRequest<RecoveryPolicy[]>('/v1/recovery/policies'),
    platformRequest<StoreList>('/v1/commerce/stores'),
  ]);
  const failure = firstFailure(opportunities, policies, stores);
  if (failure) {
    return (
      <PageShell>
        <EmptyState title={t('recovery.unavailableTitle')} description={t(failure)} />
      </PageShell>
    );
  }
  if (opportunities.kind !== 'success' || policies.kind !== 'success' || stores.kind !== 'success')
    return null;

  const active = opportunities.data.filter((item) => ['ELIGIBLE', 'ACTIVE'].includes(item.status));
  const recovered = opportunities.data.filter((item) => item.status === 'RECOVERED');
  const suppressed = opportunities.data.filter((item) => item.status === 'SUPPRESSED');
  const potentialValue = active.reduce((sum, item) => sum + item.potentialValueMinor, 0);
  const recoveredValue = recovered.reduce((sum, item) => sum + (item.recoveredValueMinor ?? 0), 0);

  return (
    <PageShell aria-labelledby="recovery-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('recovery.eyebrow')}
          title={<span id="recovery-title">{t('recovery.heading')}</span>}
          description={t('recovery.intro')}
          actions={
            <form action={expireRecoveryOpportunities}>
              <button className="ds-button ds-button--secondary" type="submit">
                {t('recovery.expireDue')}
              </button>
            </form>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard
            label={t('recovery.metric.active')}
            value={formatNumber(locale, active.length)}
          />
          <MetricCard
            label={t('recovery.metric.potential')}
            value={formatNumber(locale, potentialValue / 100)}
          />
          <MetricCard
            label={t('recovery.metric.recovered')}
            value={formatNumber(locale, recoveredValue / 100)}
          />
          <MetricCard
            label={t('recovery.metric.suppressed')}
            value={formatNumber(locale, suppressed.length)}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.discoveryEyebrow')}</p>
                <h2>{t('recovery.detectHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('recovery.canonicalOrder')}</StatusBadge>
            </div>
            <form
              action={detectRecoveryOpportunity}
              className="identity-form identity-form--inline"
            >
              <div className="identity-field">
                <label htmlFor="recovery-order-id">{t('recovery.orderIdLabel')}</label>
                <input
                  id="recovery-order-id"
                  name="orderId"
                  required
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('recovery.detect')}
              </button>
            </form>
            <p className="identity-muted">{t('recovery.detectNote')}</p>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('common.policyEyebrow')}</p>
                <h2>{t('recovery.policyHeading')}</h2>
              </div>
              <StatusBadge tone="warning">{t('common.highRiskChange')}</StatusBadge>
            </div>
            {stores.data.items.length ? (
              <ApprovalActionForm
                action={saveRecoveryPolicy}
                approvalAction="recovery.policy.upsert"
                resourceId="recovery-policy"
                className="identity-form"
                submitLabel={t('recovery.savePolicy')}
                finishLabel={t('recovery.savePolicyNow')}
                submitClassName="ds-button ds-button--secondary"
              >
                <div className="identity-form-grid">
                  <FieldSelect
                    id="recovery-policy-store"
                    name="storeId"
                    label={t('common.store')}
                    selectLabel={t('common.select')}
                    options={stores.data.items.map((store) => ({
                      value: store.id,
                      label: store.name,
                    }))}
                  />
                  <FieldInput
                    id="recovery-policy-name"
                    name="name"
                    label={t('common.policyName')}
                    value={t('recovery.standardPolicy')}
                  />
                  <NumberField
                    id="recovery-delay"
                    name="abandonmentDelayMinutes"
                    label={t('recovery.delay')}
                    value={60}
                    min={1}
                  />
                  <NumberField
                    id="recovery-ttl"
                    name="opportunityTtlHours"
                    label={t('recovery.ttl')}
                    value={72}
                    min={1}
                  />
                  <NumberField
                    id="recovery-attempts"
                    name="maxAttempts"
                    label={t('recovery.maxAttempts')}
                    value={3}
                    min={1}
                    max={20}
                  />
                  <NumberField
                    id="recovery-cooldown"
                    name="cooldownMinutes"
                    label={t('recovery.cooldown')}
                    value={240}
                    min={1}
                  />
                  <NumberField
                    id="recovery-attribution"
                    name="attributionWindowHours"
                    label={t('recovery.attributionWindow')}
                    value={168}
                    min={1}
                  />
                  <NumberField
                    id="recovery-percent"
                    name="maxOfferPercentBasisPoints"
                    label={t('recovery.maxDiscountBps')}
                    value={1000}
                    min={0}
                    max={10000}
                  />
                  <NumberField
                    id="recovery-fixed"
                    name="maxOfferAmountMinor"
                    label={t('recovery.maxFixedOffer')}
                    value={0}
                    min={0}
                  />
                </div>
                <fieldset className="identity-field">
                  <legend>{t('recovery.allowedChannels')}</legend>
                  <div className="identity-role-list">
                    {['WHATSAPP', 'EMAIL', 'MESSENGER', 'INSTAGRAM'].map((channel) => (
                      <label key={channel}>
                        <input
                          name="channels"
                          type="checkbox"
                          value={channel}
                          defaultChecked={channel === 'WHATSAPP' || channel === 'EMAIL'}
                        />{' '}
                        {enumLabel(locale, 'channel', channel)}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </ApprovalActionForm>
            ) : (
              <EmptyState
                title={t('common.noStoresTitle')}
                description={t('recovery.noStoresDescription')}
              />
            )}
            {policies.data.length ? (
              <div className="identity-role-list" aria-label={t('recovery.activePolicies')}>
                {policies.data.map((policy) => (
                  <StatusBadge
                    key={policy.id}
                    tone={policy.status === 'ACTIVE' ? 'success' : 'neutral'}
                  >
                    <bdi>{policy.name}</bdi> ·{' '}
                    {policy.channels
                      .map((channel) => enumLabel(locale, 'channel', channel))
                      .join(' / ')}
                  </StatusBadge>
                ))}
              </div>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('common.queueEyebrow')}</p>
                <h2>{t('recovery.queueHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('common.tenantScoped')}</StatusBadge>
            </div>
            {opportunities.data.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table">
                  <thead>
                    <tr>
                      <th>{t('common.order')}</th>
                      <th>{t('common.customer')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('common.value')}</th>
                      <th>{t('recovery.column.attempts')}</th>
                      <th>{t('common.expires')}</th>
                      <th>{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {opportunities.data.map((item) => (
                      <tr key={item.id}>
                        <td data-label={t('common.order')}>
                          <bdi>{item.orderNumber}</bdi>
                        </td>
                        <td data-label={t('common.customer')}>
                          <bdi>{item.customerName}</bdi>
                        </td>
                        <td data-label={t('common.status')}>
                          <StatusBadge tone={statusTone(item.status)}>
                            {enumLabel(locale, 'recoveryStatus', item.status)}
                          </StatusBadge>
                        </td>
                        <td data-label={t('common.value')}>
                          {formatNumber(locale, item.potentialValueMinor / 100)} {item.currency}
                        </td>
                        <td data-label={t('recovery.column.attempts')}>
                          {formatNumber(locale, item.attemptCount)}
                        </td>
                        <td data-label={t('common.expires')}>
                          {formatDateTime(locale, item.expiresAt)}
                        </td>
                        <td data-label={t('common.action')}>
                          <a
                            className="ds-button ds-button--secondary"
                            href={`/recovery/${encodeURIComponent(item.id)}`}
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
                title={t('recovery.noOpportunitiesTitle')}
                description={t('recovery.noOpportunitiesDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function FieldInput({
  id,
  name,
  label,
  value,
  placeholder,
}: {
  id: string;
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} defaultValue={value} placeholder={placeholder} />
    </div>
  );
}

function NumberField({
  id,
  name,
  label,
  value,
  min,
  max,
}: {
  id: string;
  name: string;
  label: string;
  value: number;
  min: number;
  max?: number;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} type="number" defaultValue={value} min={min} max={max} required />
    </div>
  );
}

function FieldSelect({
  id,
  name,
  label,
  selectLabel,
  options,
}: {
  id: string;
  name: string;
  label: string;
  selectLabel: string;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} name={name} required defaultValue="">
        <option value="" disabled>
          {selectLabel}
        </option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function firstFailure(...results: Array<{ kind: string }>): MessageKey | undefined {
  const failed = results.find((result) => result.kind !== 'success');
  if (!failed) return undefined;
  if (failed.kind === 'authentication_required') return 'common.message.signIn';
  if (failed.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'recovery.unavailableDescription';
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'RECOVERED') return 'success';
  if (['SUPPRESSED', 'CANCELLED'].includes(status)) return 'danger';
  if (status === 'EXPIRED') return 'neutral';
  if (['ELIGIBLE', 'ACTIVE'].includes(status)) return 'warning';
  return 'info';
}
