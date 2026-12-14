import type { Metadata } from 'next';
import { ApprovalActionForm } from '../approval-action-form';
import { platformRequest } from '../campaigns/platform-api';
import { enumLabel } from '../i18n/enums';
import { formatNumber } from '../i18n/locale';
import { translatePlural } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import {
  createCustomerExport,
  dryRunRetention,
  eraseCustomer,
  setRetention,
  updateConsent,
} from './actions';
import {
  categoryLabel,
  formatDateTime,
  policyStateLabel,
  retentionLabel,
  totalCounts,
} from './governance-format';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('governance.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Overview {
  inventory: readonly {
    table: string;
    category: string;
    purpose: string;
    retentionClass: string;
    tenantOwned: boolean;
    exemptReason?: string;
  }[];
  retention: readonly {
    dataClass: string;
    labelEn: string;
    labelAr: string;
    purgeDescriptionEn: string;
    purgeDescriptionAr: string;
    floorDays: number;
    enabled: boolean;
    retainDays: number | null;
  }[];
  exports: readonly {
    id: string;
    customerId: string;
    status: string;
    counts: Record<string, number>;
    truncatedSections: readonly string[];
    expiresAt: string;
    downloadCount: number;
    createdAt: string;
  }[];
  erasures: readonly {
    id: string;
    customerId: string;
    counts: Record<string, number>;
    createdAt: string;
  }[];
  purges: readonly { dataClass: string; deletedCount: number; createdAt: string }[];
  erasurePlan: readonly { area: string; labelEn: string; labelAr: string }[];
  exportTtlDays: number;
}

interface Consent {
  customerId: string;
  items: readonly {
    channel: string;
    status: string;
    source: string;
    capturedAt: string | null;
    reason: string | null;
  }[];
}

interface PageProps {
  searchParams: Promise<{ customerId?: string }>;
}

export default async function GovernancePage({ searchParams }: PageProps) {
  const { customerId } = await searchParams;
  const { locale, t } = await getTranslations();
  // API data labels ship in both languages; show only the active locale's.
  const dataLabel = (en: string, ar: string) => (locale === 'ar' ? ar : en);
  const overviewResult = await platformRequest<Overview>('/v1/governance/overview');
  if (overviewResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('governance.unavailableTitle')}
          description={t('governance.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const overview = overviewResult.data;
  const consentResult = customerId
    ? await platformRequest<Consent>(
        `/v1/governance/customers/${encodeURIComponent(customerId)}/consent`,
      )
    : null;
  const consent = consentResult?.kind === 'success' ? consentResult.data : null;

  return (
    <PageShell aria-labelledby="governance-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('governance.eyebrow')}
          title={<span id="governance-title">{t('governance.heading')}</span>}
          description={t('governance.description')}
        />

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('governance.retentionEyebrow')}</p>
                <h2>{t('governance.retentionTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('governance.turningOnNeedsApproval')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('governance.retentionIntro')}</p>
            {overview.retention.map((policy) => (
              <div key={policy.dataClass}>
                <p>
                  <strong>{dataLabel(policy.labelEn, policy.labelAr)}</strong> —{' '}
                  {policyStateLabel(locale, policy.enabled, policy.retainDays)} (
                  {t('governance.policyMinimum', { days: policy.floorDays })})
                </p>
                <p className="identity-muted">
                  {dataLabel(policy.purgeDescriptionEn, policy.purgeDescriptionAr)}
                </p>
                <ApprovalActionForm
                  action={setRetention}
                  approvalAction="governance.retention.set"
                  resourceId={policy.dataClass}
                  buttons={[
                    {
                      label: t('governance.saveAndTurnOn'),
                      finishLabel: t('governance.turnOnNow'),
                      name: 'intent',
                      value: 'enable',
                      className: 'ds-button ds-button--primary',
                    },
                    {
                      label: t('governance.keepForever'),
                      name: 'intent',
                      value: 'disable',
                      className: 'ds-button ds-button--secondary',
                    },
                  ]}
                >
                  <input type="hidden" name="dataClass" value={policy.dataClass} />
                  <div className="identity-form-grid">
                    <label>
                      {t('governance.keepForDays')}
                      <input
                        name="retainDays"
                        type="number"
                        min={policy.floorDays}
                        defaultValue={policy.retainDays ?? Math.max(policy.floorDays, 365)}
                        required
                      />
                    </label>
                  </div>
                </ApprovalActionForm>
              </div>
            ))}

            <h3>{t('governance.checkFirst')}</h3>
            <ApprovalActionForm
              action={dryRunRetention}
              approvalAction="governance.retention.dry-run"
              resourceId="dry-run"
              submitLabel={t('governance.countWouldDelete')}
              submitClassName="ds-button ds-button--secondary"
            >
              <div className="identity-form-grid">
                <label>
                  {t('governance.data')}
                  <select name="dataClass" required>
                    {overview.retention.map((policy) => (
                      <option key={policy.dataClass} value={policy.dataClass}>
                        {dataLabel(policy.labelEn, policy.labelAr)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('governance.keepForDays')}
                  <input name="retainDays" type="number" min={1} defaultValue={365} required />
                </label>
              </div>
            </ApprovalActionForm>
            {overview.purges.length > 0 ? (
              <p className="identity-muted">
                {t('governance.recentCleanups', {
                  items: overview.purges
                    .slice(0, 5)
                    .map((purge) =>
                      t('governance.cleanupItem', {
                        label: retentionLabel(locale, purge.dataClass),
                        count: purge.deletedCount,
                        when: formatDateTime(locale, purge.createdAt),
                      }),
                    )
                    .join(' · '),
                })}
              </p>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('governance.customerDataEyebrow')}</p>
                <h2>{t('governance.customerDataTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('governance.needsApproval')}</StatusBadge>
            </div>

            <h3>{t('governance.exportTitle')}</h3>
            <p className="identity-muted">
              {t('governance.exportDescription', { days: overview.exportTtlDays })}
            </p>
            <ApprovalActionForm
              action={createCustomerExport}
              approvalAction="governance.customer_export.create"
              resourceId="customer-export"
              submitLabel={t('governance.createExport')}
              finishLabel={t('governance.createExportNow')}
            >
              <div className="identity-form-grid">
                <label>
                  {t('governance.customerId')}
                  <input
                    name="customerId"
                    required
                    placeholder={t('governance.customerIdPlaceholder')}
                  />
                </label>
              </div>
            </ApprovalActionForm>
            {overview.exports.length > 0 ? (
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('governance.exportsLabel')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('governance.created')}</th>
                      <th scope="col">{t('governance.records')}</th>
                      <th scope="col">{t('governance.state')}</th>
                      <th scope="col">{t('common.expires')}</th>
                      <th scope="col">{t('governance.download')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.exports.map((job) => (
                      <tr key={job.id}>
                        <td>{formatDateTime(locale, job.createdAt)}</td>
                        <td>
                          {formatNumber(locale, totalCounts(job.counts))}
                          {job.truncatedSections.length > 0
                            ? ` (${t('governance.sectionsCapped', {
                                sections: job.truncatedSections.join(', '),
                              })})`
                            : ''}
                        </td>
                        <td>
                          <StatusBadge tone={job.status === 'ready' ? 'success' : 'neutral'}>
                            {job.status === 'ready'
                              ? t('governance.exportReady')
                              : t('governance.exportExpired')}
                          </StatusBadge>
                        </td>
                        <td>{formatDateTime(locale, job.expiresAt)}</td>
                        <td>
                          {job.status === 'ready' ? (
                            <form
                              action={`/governance/download/${encodeURIComponent(job.id)}`}
                              method="post"
                            >
                              <button className="ds-button ds-button--primary" type="submit">
                                {t('governance.downloadJson')}
                              </button>
                            </form>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="identity-muted">{t('governance.noExports')}</p>
            )}

            <h3>{t('governance.eraseTitle')}</h3>
            <p className="identity-muted">{t('governance.eraseWarning')}</p>
            <ul>
              {overview.erasurePlan.map((step) => (
                <li key={step.area}>{dataLabel(step.labelEn, step.labelAr)}</li>
              ))}
            </ul>
            <ApprovalActionForm
              action={eraseCustomer}
              approvalAction="governance.customer.erase"
              resourceId="customer-erasure"
              submitLabel={t('governance.eraseCustomer')}
              finishLabel={t('governance.eraseNow')}
              submitClassName="ds-button ds-button--danger"
            >
              <div className="identity-form-grid">
                <label>
                  {t('governance.customerId')}
                  <input
                    name="customerId"
                    required
                    placeholder={t('governance.customerIdPlaceholder')}
                  />
                </label>
              </div>
              <label className="identity-checkbox-row">
                <input type="checkbox" name="confirm" value="yes" required />{' '}
                {t('governance.eraseConfirm')}
              </label>
            </ApprovalActionForm>
            {overview.erasures.length > 0 ? (
              <p className="identity-muted">
                {t('governance.erasedSoFar', {
                  items: overview.erasures
                    .slice(0, 5)
                    .map((record) =>
                      translatePlural(locale, 'governance.erasedItem', totalCounts(record.counts), {
                        when: formatDateTime(locale, record.createdAt),
                      }),
                    )
                    .join(' · '),
                })}
              </p>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('governance.consentEyebrow')}</p>
                <h2>{t('governance.consentTitle')}</h2>
              </div>
            </div>
            <form method="get">
              <div className="identity-form-grid">
                <label>
                  {t('governance.customerId')}
                  <input name="customerId" defaultValue={customerId ?? ''} required />
                </label>
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('governance.lookUpConsent')}
              </button>
            </form>
            {consent ? (
              consent.items.length > 0 ? (
                <div className="identity-table-wrap">
                  <table className="identity-table" aria-label={t('governance.consentLabel')}>
                    <thead>
                      <tr>
                        <th scope="col">{t('governance.channel')}</th>
                        <th scope="col">{t('governance.state')}</th>
                        <th scope="col">{t('governance.from')}</th>
                        <th scope="col">{t('governance.when')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {consent.items.map((item) => (
                        <tr key={item.channel}>
                          <td>{enumLabel(locale, 'channel', item.channel)}</td>
                          <td>{enumLabel(locale, 'consentStatus', item.status)}</td>
                          <td>
                            <bdi>{item.source}</bdi>
                          </td>
                          <td>{formatDateTime(locale, item.capturedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="identity-muted">{t('governance.noConsent')}</p>
              )
            ) : null}
            <p className="identity-muted">{t('governance.consentNote')}</p>
            <ApprovalActionForm
              action={updateConsent}
              approvalAction="governance.consent.update"
              resourceId="consent-update"
              submitLabel={t('governance.saveConsent')}
            >
              <div className="identity-form-grid">
                <label>
                  {t('governance.customerId')}
                  <input name="customerId" defaultValue={customerId ?? ''} required />
                </label>
                <label>
                  {t('governance.channel')}
                  <select name="channel" required>
                    {['WHATSAPP', 'EMAIL', 'SMS', 'MESSENGER', 'INSTAGRAM', 'PUSH'].map(
                      (channel) => (
                        <option key={channel} value={channel}>
                          {enumLabel(locale, 'channel', channel)}
                        </option>
                      ),
                    )}
                  </select>
                </label>
                <label>
                  {t('governance.state')}
                  <select name="status" required>
                    <option value="OPTED_OUT">{t('enum.consentStatus.optedOut')}</option>
                    <option value="UNKNOWN">{t('enum.consentStatus.unknown')}</option>
                  </select>
                </label>
                <label>
                  {t('governance.whereFrom')}
                  <input
                    name="source"
                    required
                    maxLength={120}
                    placeholder={t('governance.sourcePlaceholder')}
                  />
                </label>
                <label>
                  {t('governance.reasonOptional')}
                  <input name="reason" maxLength={1000} />
                </label>
              </div>
            </ApprovalActionForm>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('governance.inventoryEyebrow')}</p>
                <h2>{t('governance.inventoryTitle')}</h2>
              </div>
              <StatusBadge tone="neutral">
                {translatePlural(locale, 'governance.tables', overview.inventory.length)}
              </StatusBadge>
            </div>
            <div className="identity-table-wrap">
              <table className="identity-table" aria-label={t('governance.inventoryLabel')}>
                <thead>
                  <tr>
                    <th scope="col">{t('governance.data')}</th>
                    <th scope="col">{t('governance.kind')}</th>
                    <th scope="col">{t('governance.whyExists')}</th>
                    <th scope="col">{t('governance.keptHowLong')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.inventory.map((entry) => (
                    <tr key={entry.table}>
                      <td>
                        <code>{entry.table}</code>
                      </td>
                      <td>{categoryLabel(locale, entry.category)}</td>
                      {/* Purpose / exemption text is API data, shown as returned. */}
                      <td>{entry.exemptReason ?? entry.purpose}</td>
                      <td>{retentionLabel(locale, entry.retentionClass)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
