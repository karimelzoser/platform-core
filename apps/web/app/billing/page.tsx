import type { Metadata } from 'next';
import Link from 'next/link';
import { ApprovalActionForm } from '../approval-action-form';
import { platformRequest } from '../campaigns/platform-api';
import { enumLabel } from '../i18n/enums';
import { formatDate, formatMoneyMinor, formatNumber } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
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
  changePlan,
  generateInvoice,
  issueInvoice,
  markInvoicePaid,
  setSubscriptionStatus,
  voidInvoice,
} from './actions';
import { invoiceStatusTone, policyLabel, quotaBarPercent } from './billing-format';

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  draft_created: 'billing.message.draftCreated',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('billing.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Quota {
  meterKey: string;
  unit: string;
  labelEn: string;
  labelAr: string;
  includedQuantity: number | null;
  overagePriceMinor: number | null;
  policy: string;
}

interface Plan {
  key: string;
  nameEn: string;
  nameAr: string;
  priceMinor: number;
  currency: string;
  features: Record<string, boolean>;
  quotas: readonly Quota[];
}

interface UsageEntry extends Quota {
  usedQuantity: number;
  overageQuantity: number;
  percentUsed: number | null;
  state: string;
}

interface Overview {
  subscription: {
    planKey: string;
    status: string;
    periodStart: string;
    periodEnd: string;
    implicit: boolean;
  };
  plan: Plan;
  plans: readonly Plan[];
  usage: readonly UsageEntry[];
  otherUsage: readonly { meterKey: string; quantity: number }[];
  paymentCollection: string;
}

interface InvoiceSummary {
  id: string;
  invoiceNumber: string;
  status: string;
  planKey: string;
  currency: string;
  periodStart: string;
  periodEnd: string;
  totalMinor: number;
  paymentReference: string | null;
  createdAt: string;
}

interface InvoiceDetail extends InvoiceSummary {
  lines: readonly {
    kind: string;
    description: string;
    quantity: number;
    unitPriceMinor: number;
    amountMinor: number;
    currency: string;
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string; invoiceId?: string; invoiceNumber?: string }>;
}

export default async function BillingPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message, invoiceId, invoiceNumber } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const overviewResult = await platformRequest<Overview>('/v1/billing/overview');
  if (overviewResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('billing.unavailableTitle')}
          description={t('billing.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const overview = overviewResult.data;
  const { subscription, plan } = overview;
  const planName = (candidate: Plan) => (locale === 'ar' ? candidate.nameAr : candidate.nameEn);
  const quotaLabel = (entry: Quota) => (locale === 'ar' ? entry.labelAr : entry.labelEn);

  const invoicesResult = await platformRequest<{
    items: readonly InvoiceSummary[];
    total: number;
  }>('/v1/billing/invoices?limit=50');
  const invoices = invoicesResult.kind === 'success' ? invoicesResult.data.items : [];
  const selectedId = invoiceId ?? invoices[0]?.id;
  const detailResult = selectedId
    ? await platformRequest<InvoiceDetail>(`/v1/billing/invoices/${encodeURIComponent(selectedId)}`)
    : null;
  const detail = detailResult?.kind === 'success' ? detailResult.data : null;

  return (
    <PageShell aria-labelledby="billing-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('billing.eyebrow')}
          title={<span id="billing-title">{t('billing.heading')}</span>}
          description={t('billing.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey, { number: invoiceNumber ?? '' })}
          </div>
        ) : null}
        {/* English-only API data, shown as returned. */}
        <p className="identity-muted">{overview.paymentCollection}</p>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('billing.currentPlanEyebrow')}</p>
                <h2>
                  <bdi>{planName(plan)}</bdi> —{' '}
                  {t('billing.perMonth', {
                    price: formatMoneyMinor(locale, plan.priceMinor, plan.currency),
                  })}
                </h2>
              </div>
              <StatusBadge
                tone={
                  subscription.status === 'active'
                    ? 'success'
                    : subscription.status === 'cancelled'
                      ? 'danger'
                      : subscription.status === 'past_due'
                        ? 'warning'
                        : 'info'
                }
              >
                {enumLabel(locale, 'subscriptionStatus', subscription.status)}
              </StatusBadge>
            </div>
            <p className="identity-muted">
              {t('billing.period', {
                start: formatDate(locale, subscription.periodStart),
                end: formatDate(locale, subscription.periodEnd),
              })}
              {subscription.implicit ? ` ${t('billing.trialNote')}` : ''}
              {subscription.status === 'cancelled' ? ` ${t('billing.cancelledNote')}` : ''}
            </p>
            <div className="identity-actions-row">
              {subscription.status !== 'cancelled' ? (
                <ApprovalActionForm
                  action={setSubscriptionStatus}
                  approvalAction="billing.subscription.status"
                  resourceId="subscription-cancel"
                  submitLabel={t('billing.cancel')}
                  finishLabel={t('billing.cancelNow')}
                  submitClassName="ds-button ds-button--danger"
                >
                  <input type="hidden" name="status" value="cancelled" />
                </ApprovalActionForm>
              ) : (
                <ApprovalActionForm
                  action={setSubscriptionStatus}
                  approvalAction="billing.subscription.status"
                  resourceId="subscription-reactivate"
                  submitLabel={t('billing.reactivate')}
                  finishLabel={t('billing.reactivateNow')}
                >
                  <input type="hidden" name="status" value="active" />
                </ApprovalActionForm>
              )}
              {subscription.status === 'active' ? (
                <ApprovalActionForm
                  action={setSubscriptionStatus}
                  approvalAction="billing.subscription.status"
                  resourceId="subscription-past-due"
                  submitLabel={t('billing.markPastDue')}
                  finishLabel={t('billing.markPastDueNow')}
                  submitClassName="ds-button ds-button--secondary"
                >
                  <input type="hidden" name="status" value="past_due" />
                </ApprovalActionForm>
              ) : null}
              {subscription.status === 'past_due' ? (
                <ApprovalActionForm
                  action={setSubscriptionStatus}
                  approvalAction="billing.subscription.status"
                  resourceId="subscription-active"
                  submitLabel={t('billing.markActive')}
                  finishLabel={t('billing.markActiveNow')}
                  submitClassName="ds-button ds-button--secondary"
                >
                  <input type="hidden" name="status" value="active" />
                </ApprovalActionForm>
              ) : null}
            </div>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('billing.usageEyebrow')}</p>
                <h2>{t('billing.usageTitle')}</h2>
              </div>
            </div>
            {overview.usage.map((entry) => (
              <div key={entry.meterKey}>
                <p>
                  <strong>
                    <bdi>{quotaLabel(entry)}</bdi>
                  </strong>{' '}
                  —{' '}
                  {t('billing.usageLine', {
                    used: formatNumber(locale, entry.usedQuantity),
                    included:
                      entry.includedQuantity === null
                        ? t('billing.unlimited')
                        : formatNumber(locale, entry.includedQuantity),
                    unit: entry.unit,
                  })}
                  {entry.percentUsed !== null
                    ? t('billing.percentSuffix', { percent: Math.round(entry.percentUsed) })
                    : ''}
                  {entry.overageQuantity > 0
                    ? t('billing.overSuffix', {
                        count: formatNumber(locale, entry.overageQuantity),
                      })
                    : ''}
                </p>
                <div
                  className="ds-quota-bar"
                  role="progressbar"
                  aria-label={t('billing.usageAria', { label: quotaLabel(entry) })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(quotaBarPercent(entry.percentUsed))}
                  data-state={entry.state}
                >
                  <div
                    className="ds-quota-bar__fill"
                    style={{ inlineSize: `${String(quotaBarPercent(entry.percentUsed))}%` }}
                  />
                </div>
                <p className="identity-muted">
                  {policyLabel(locale, entry.policy, entry.overagePriceMinor, plan.currency)}
                </p>
              </div>
            ))}
            {overview.otherUsage.length ? (
              <p className="identity-muted">
                {t('billing.otherUsage', {
                  list: overview.otherUsage
                    .map((entry) => `${entry.meterKey} ${formatNumber(locale, entry.quantity)}`)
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
                <p className="ds-eyebrow">{t('billing.plansEyebrow')}</p>
                <h2>{t('billing.changePlan')}</h2>
              </div>
              <StatusBadge tone="warning">{t('billing.needsApproval')}</StatusBadge>
            </div>
            <div className="identity-table-wrap">
              <table className="identity-table" aria-label={t('billing.plansLabel')}>
                <thead>
                  <tr>
                    <th scope="col">{t('billing.plan')}</th>
                    <th scope="col">{t('billing.price')}</th>
                    <th scope="col">{t('billing.includedMonthly')}</th>
                    <th scope="col">{t('common.action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.plans.map((candidate) => (
                    <tr key={candidate.key}>
                      <td>
                        <bdi>{planName(candidate)}</bdi>
                        {candidate.key === subscription.planKey ? t('billing.currentSuffix') : ''}
                      </td>
                      <td>
                        {t('billing.perMonth', {
                          price: formatMoneyMinor(locale, candidate.priceMinor, candidate.currency),
                        })}
                      </td>
                      <td>
                        {candidate.quotas
                          .map(
                            (entry) =>
                              `${quotaLabel(entry)} ${
                                entry.includedQuantity === null
                                  ? t('billing.unlimited')
                                  : formatNumber(locale, entry.includedQuantity)
                              }`,
                          )
                          .join(' · ')}
                      </td>
                      <td>
                        {candidate.key === subscription.planKey &&
                        subscription.status !== 'trial' &&
                        subscription.status !== 'cancelled' ? (
                          t('billing.currentPlan')
                        ) : (
                          <ApprovalActionForm
                            action={changePlan}
                            approvalAction="billing.plan.change"
                            resourceId={`plan-${candidate.key}`}
                            submitLabel={t('billing.choose', { name: planName(candidate) })}
                            finishLabel={t('billing.chooseNow', { name: planName(candidate) })}
                            submitClassName="ds-button ds-button--secondary"
                          >
                            <input type="hidden" name="planKey" value={candidate.key} />
                          </ApprovalActionForm>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="identity-muted">{t('billing.planChangeNote')}</p>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('billing.invoicesEyebrow')}</p>
                <h2>{t('billing.invoices')}</h2>
              </div>
              <form action={generateInvoice}>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('billing.generateDraft')}
                </button>
              </form>
            </div>
            {invoices.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('billing.invoicesLabel')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('billing.number')}</th>
                      <th scope="col">{t('billing.periodColumn')}</th>
                      <th scope="col">{t('billing.total')}</th>
                      <th scope="col">{t('common.status')}</th>
                      <th scope="col">{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.map((invoice) => (
                      <tr key={invoice.id}>
                        <td>
                          <bdi>{invoice.invoiceNumber}</bdi>
                        </td>
                        <td>
                          {formatDate(locale, invoice.periodStart)} –{' '}
                          {formatDate(locale, invoice.periodEnd)}
                        </td>
                        <td>{formatMoneyMinor(locale, invoice.totalMinor, invoice.currency)}</td>
                        <td>
                          <StatusBadge tone={invoiceStatusTone(invoice.status)}>
                            {enumLabel(locale, 'invoiceStatus', invoice.status)}
                          </StatusBadge>
                        </td>
                        <td>
                          <Link
                            className="ds-button ds-button--secondary"
                            href={`/billing?invoiceId=${encodeURIComponent(invoice.id)}`}
                          >
                            {t('billing.view')}
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('billing.noInvoicesTitle')}
                description={t('billing.noInvoicesDescription')}
              />
            )}

            {detail ? (
              <Stack>
                <div className="identity-section-heading">
                  <div>
                    <p className="ds-eyebrow">{t('billing.detailEyebrow')}</p>
                    <h3>
                      {t('billing.detailHeading', {
                        number: detail.invoiceNumber,
                        status: enumLabel(locale, 'invoiceStatus', detail.status),
                        total: formatMoneyMinor(locale, detail.totalMinor, detail.currency),
                      })}
                    </h3>
                  </div>
                </div>
                <div className="identity-table-wrap">
                  <table
                    className="identity-table"
                    aria-label={t('billing.linesLabel', { number: detail.invoiceNumber })}
                  >
                    <thead>
                      <tr>
                        <th scope="col">{t('billing.line')}</th>
                        <th scope="col">{t('billing.quantity')}</th>
                        <th scope="col">{t('billing.unitPrice')}</th>
                        <th scope="col">{t('billing.amount')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.lines.map((line, index) => (
                        <tr key={`${line.kind}-${String(index)}`}>
                          {/* English-only API data, shown as returned. */}
                          <td>{line.description}</td>
                          <td>{formatNumber(locale, line.quantity)}</td>
                          <td>{formatMoneyMinor(locale, line.unitPriceMinor, line.currency)}</td>
                          <td>{formatMoneyMinor(locale, line.amountMinor, line.currency)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {detail.paymentReference ? (
                  <p className="identity-muted">
                    {t('billing.paymentReference', { reference: detail.paymentReference })}
                  </p>
                ) : null}
                <div className="identity-actions-row">
                  {detail.status === 'draft' ? (
                    <ApprovalActionForm
                      action={issueInvoice}
                      approvalAction="billing.invoice.issue"
                      resourceId={detail.id}
                      submitLabel={t('billing.issue')}
                      finishLabel={t('billing.issueNow')}
                    >
                      <input type="hidden" name="invoiceId" value={detail.id} />
                    </ApprovalActionForm>
                  ) : null}
                  {detail.status === 'issued' ? (
                    <ApprovalActionForm
                      action={markInvoicePaid}
                      approvalAction="billing.invoice.mark_paid"
                      resourceId={detail.id}
                      className="identity-form"
                      submitLabel={t('billing.markPaid')}
                      finishLabel={t('billing.markPaidNow')}
                    >
                      <input type="hidden" name="invoiceId" value={detail.id} />
                      <div className="identity-field">
                        <label htmlFor="billing-payment-reference">
                          {t('billing.paymentReferenceOptional')}
                        </label>
                        <input
                          id="billing-payment-reference"
                          name="paymentReference"
                          maxLength={200}
                          placeholder={t('billing.paymentReferencePlaceholder')}
                        />
                      </div>
                    </ApprovalActionForm>
                  ) : null}
                  {detail.status === 'draft' || detail.status === 'issued' ? (
                    <ApprovalActionForm
                      action={voidInvoice}
                      approvalAction="billing.invoice.void"
                      resourceId={detail.id}
                      submitLabel={t('billing.void')}
                      finishLabel={t('billing.voidNow')}
                      submitClassName="ds-button ds-button--danger"
                    >
                      <input type="hidden" name="invoiceId" value={detail.id} />
                    </ApprovalActionForm>
                  ) : null}
                </div>
                <p className="identity-muted">{t('billing.invoiceApprovalNote')}</p>
              </Stack>
            ) : null}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
