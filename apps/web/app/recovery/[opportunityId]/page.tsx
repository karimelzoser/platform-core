import type { Metadata } from 'next';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, formatMoneyMinor, formatNumber } from '../../i18n/locale';
import { translatePlural, type MessageKey } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import {
  EmptyState,
  MetricCard,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../../ui-primitives';
import { ApprovalActionForm } from '../../approval-action-form';
import { createRecoveryOffer, dispatchRecoveryAttempt, markRecoveryAttributed } from '../actions';
import { platformRequest } from '../platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('recovery.detailTitle')} | ${t('shell.brand')}` };
}

const MESSAGE_KEYS: Record<string, MessageKey> = {
  detected: 'recovery.done.detected',
  message_queued: 'recovery.done.messageQueued',
  attributed: 'recovery.done.attributed',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};
export const dynamic = 'force-dynamic';

interface RecoveryDetail {
  id: string;
  storeId: string;
  sourceOrderId: string;
  orderNumber: string;
  sourceOrderStatus: string;
  customerId: string;
  customerName: string;
  status: string;
  potentialValueMinor: number;
  currency: string;
  detectedAt: string;
  eligibleAt: string;
  expiresAt: string;
  suppressionCode: string | null;
  suppressionReason: string | null;
  temporalWorkflowId: string;
  recoveredOrderId: string | null;
  attributedAttemptId: string | null;
  recoveredAt: string | null;
  recoveredValueMinor: number | null;
  attempts: readonly {
    id: string;
    sequence: number;
    channel: string;
    status: string;
    conversationId: string;
    messageId: string | null;
    offerId: string | null;
    body: string;
    scheduledAt: string;
    queuedAt: string | null;
    sentAt: string | null;
    deliveredAt: string | null;
    failedAt: string | null;
    lastError: string | null;
  }[];
  offers: readonly {
    id: string;
    type: string;
    percentBasisPoints: number | null;
    amountMinor: number | null;
    currency: string | null;
    code: string | null;
    status: string;
    expiresAt: string;
  }[];
  conversations: readonly { id: string; channel: string; status: string }[];
  preferences: readonly {
    channel: string;
    status: string;
    suppressedUntil: string | null;
    reason: string | null;
  }[];
  timeline: readonly {
    eventType: string;
    data: Record<string, unknown>;
    occurredAt: string;
  }[];
}

interface PageProps {
  params: Promise<{ opportunityId: string }>;
  searchParams: Promise<{ message?: string }>;
}

export default async function RecoveryDetailPage({ params, searchParams }: PageProps) {
  const { opportunityId } = await params;
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const result = await platformRequest<RecoveryDetail>(
    `/v1/recovery/${encodeURIComponent(opportunityId)}`,
  );
  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('recovery.detailUnavailableTitle')}
          description={t(failureMessage(result))}
          action={
            <a className="ds-button ds-button--secondary" href="/recovery">
              {t('recovery.backToRecovery')}
            </a>
          }
        />
      </PageShell>
    );
  }
  const detail = result.data;
  const activeOffer = detail.offers.find((offer) => offer.status === 'ACTIVE');
  const eligiblePreferenceCount = detail.preferences.filter(
    (preference) => preference.status === 'OPTED_IN' && !preference.suppressedUntil,
  ).length;

  return (
    <PageShell aria-labelledby="recovery-detail-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('recovery.detailEyebrow')}
          title={<span id="recovery-detail-title">{detail.orderNumber}</span>}
          description={t('recovery.detailIntro', { name: detail.customerName })}
          actions={
            <a className="ds-button ds-button--secondary" href="/recovery">
              {t('recovery.queueLink')}
            </a>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard
            label={t('common.status')}
            value={enumLabel(locale, 'recoveryStatus', detail.status)}
          />
          <MetricCard
            label={t('recovery.metric.potential')}
            value={formatMoneyMinor(locale, detail.potentialValueMinor, detail.currency)}
          />
          <MetricCard
            label={t('recovery.column.attempts')}
            value={formatNumber(locale, detail.attempts.length)}
          />
          <MetricCard
            label={t('recovery.metric.consentChannels')}
            value={formatNumber(locale, eligiblePreferenceCount)}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.eligibilityEyebrow')}</p>
                <h2>{t('recovery.stateHeading')}</h2>
              </div>
              <StatusBadge tone={statusTone(detail.status)}>
                {enumLabel(locale, 'recoveryStatus', detail.status)}
              </StatusBadge>
            </div>
            <dl className="ds-detail-list">
              <div>
                <dt>{t('recovery.sourceOrder')}</dt>
                <dd>
                  <bdi>{detail.orderNumber}</bdi> ·{' '}
                  {enumLabel(locale, 'orderStatus', detail.sourceOrderStatus)}
                </dd>
              </div>
              <div>
                <dt>{t('recovery.eligible')}</dt>
                <dd>{formatDateTime(locale, detail.eligibleAt)}</dd>
              </div>
              <div>
                <dt>{t('common.expires')}</dt>
                <dd>{formatDateTime(locale, detail.expiresAt)}</dd>
              </div>
              <div>
                <dt>{t('recovery.workflowIdentity')}</dt>
                <dd>
                  <code>{detail.temporalWorkflowId}</code>
                </dd>
              </div>
              <div>
                <dt>{t('recovery.suppression')}</dt>
                <dd>
                  {detail.suppressionCode ? (
                    <code>{detail.suppressionCode}</code>
                  ) : (
                    t('common.none')
                  )}
                  {detail.suppressionReason ? (
                    <>
                      {' · '}
                      <bdi>{detail.suppressionReason}</bdi>
                    </>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>{t('recovery.recoveredOrder')}</dt>
                <dd>
                  {detail.recoveredOrderId ? (
                    <code>{detail.recoveredOrderId}</code>
                  ) : (
                    t('recovery.notAttributed')
                  )}
                </dd>
              </div>
            </dl>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.consentEyebrow')}</p>
                <h2>{t('recovery.readinessHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('recovery.crmMessaging')}</StatusBadge>
            </div>
            {detail.preferences.length ? (
              <div className="identity-role-list">
                {detail.preferences.map((preference) => (
                  <StatusBadge
                    key={preference.channel}
                    tone={
                      preference.status === 'OPTED_IN' && !preference.suppressedUntil
                        ? 'success'
                        : 'warning'
                    }
                  >
                    {enumLabel(locale, 'channel', preference.channel)} ·{' '}
                    {enumLabel(locale, 'consentStatus', preference.status)}
                    {preference.suppressedUntil ? ` · ${t('recovery.temporarilySuppressed')}` : ''}
                  </StatusBadge>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('recovery.noPreferenceTitle')}
                description={t('recovery.noPreferenceDescription')}
              />
            )}
            {detail.conversations.length ? (
              <p className="identity-muted">
                {translatePlural(
                  locale,
                  'recovery.conversationsAvailable',
                  detail.conversations.length,
                )}
              </p>
            ) : (
              <EmptyState
                title={t('recovery.noConversationTitle')}
                description={t('recovery.noConversationDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.offerEyebrow')}</p>
                <h2>{t('recovery.offerHeading')}</h2>
              </div>
              <StatusBadge tone="warning">{t('common.highRiskChange')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('recovery.offerNote')}</p>
            <ApprovalActionForm
              action={createRecoveryOffer}
              approvalAction="recovery.offer.create"
              resourceId={detail.id}
              className="identity-form"
              submitLabel={t('recovery.createOffer')}
              finishLabel={t('recovery.createOfferNow')}
              submitClassName="ds-button ds-button--secondary"
            >
              <input type="hidden" name="opportunityId" value={detail.id} />
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="recovery-offer-type">{t('recovery.offerType')}</label>
                  <select id="recovery-offer-type" name="offerType" defaultValue="PERCENT" required>
                    <option value="PERCENT">{enumLabel(locale, 'offerType', 'PERCENT')}</option>
                    <option value="FIXED">{enumLabel(locale, 'offerType', 'FIXED')}</option>
                    <option value="FREE_SHIPPING">
                      {enumLabel(locale, 'offerType', 'FREE_SHIPPING')}
                    </option>
                  </select>
                </div>
                <NumberField
                  id="recovery-offer-percent"
                  name="percentBasisPoints"
                  label={t('recovery.percentBps')}
                  value={500}
                />
                <NumberField
                  id="recovery-offer-amount"
                  name="amountMinor"
                  label={t('recovery.fixedAmountMinor')}
                  value={100}
                />
                <TextField
                  id="recovery-offer-currency"
                  name="currency"
                  label={t('common.currency')}
                  value={detail.currency}
                />
                <TextField
                  id="recovery-offer-code"
                  name="code"
                  label={t('recovery.codeSnapshot')}
                  value="RECOVER5"
                />
                <div className="identity-field">
                  <label htmlFor="recovery-offer-expiry">{t('recovery.expiresAt')}</label>
                  <input
                    id="recovery-offer-expiry"
                    name="expiresAt"
                    type="datetime-local"
                    required
                  />
                </div>
              </div>
            </ApprovalActionForm>
            {activeOffer ? (
              <p className="identity-muted">
                {t('recovery.activeOffer', {
                  type: enumLabel(locale, 'offerType', activeOffer.type),
                  code: activeOffer.code ? ` · ${activeOffer.code}` : '',
                  date: formatDateTime(locale, activeOffer.expiresAt),
                })}
              </p>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.outreachEyebrow')}</p>
                <h2>{t('recovery.queueMessageHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('recovery.messagingCommand')}</StatusBadge>
            </div>
            {detail.conversations.length ? (
              <form action={dispatchRecoveryAttempt} className="identity-form">
                <input type="hidden" name="opportunityId" value={detail.id} />
                <div className="identity-form-grid">
                  <div className="identity-field">
                    <label htmlFor="recovery-conversation">{t('recovery.conversation')}</label>
                    <select
                      id="recovery-conversation"
                      name="conversationId"
                      required
                      defaultValue=""
                    >
                      <option value="" disabled>
                        {t('recovery.selectConversation')}
                      </option>
                      {detail.conversations.map((conversation) => (
                        <option key={conversation.id} value={conversation.id}>
                          {enumLabel(locale, 'channel', conversation.channel)} ·{' '}
                          {shortId(conversation.id)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="recovery-channel">{t('common.channel')}</label>
                    <select
                      id="recovery-channel"
                      name="channel"
                      required
                      defaultValue={detail.conversations[0]?.channel ?? 'EMAIL'}
                    >
                      {Array.from(
                        new Set(detail.conversations.map((conversation) => conversation.channel)),
                      ).map((channel) => (
                        <option key={channel} value={channel}>
                          {enumLabel(locale, 'channel', channel)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="recovery-offer-id">{t('recovery.offer')}</label>
                    <select
                      id="recovery-offer-id"
                      name="offerId"
                      defaultValue={activeOffer?.id ?? ''}
                    >
                      <option value="">{t('recovery.noOffer')}</option>
                      {detail.offers
                        .filter((offer) => offer.status === 'ACTIVE')
                        .map((offer) => (
                          <option key={offer.id} value={offer.id}>
                            {enumLabel(locale, 'offerType', offer.type)} {offer.code ?? ''}
                          </option>
                        ))}
                    </select>
                  </div>
                </div>
                <div className="identity-field">
                  <label htmlFor="recovery-body">{t('recovery.messageBody')}</label>
                  <textarea
                    id="recovery-body"
                    name="body"
                    required
                    rows={4}
                    defaultValue={t('recovery.defaultMessage')}
                  />
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('recovery.queueOutreach')}
                </button>
              </form>
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.attributionEyebrow')}</p>
                <h2>{t('recovery.linkOrderHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('recovery.measuredRevenue')}</StatusBadge>
            </div>
            <form action={markRecoveryAttributed} className="identity-form identity-form--inline">
              <input type="hidden" name="opportunityId" value={detail.id} />
              <div className="identity-field">
                <label htmlFor="recovered-order-id">{t('recovery.recoveredOrderId')}</label>
                <input
                  id="recovered-order-id"
                  name="recoveredOrderId"
                  required
                  defaultValue={detail.sourceOrderId}
                />
              </div>
              <button className="ds-button ds-button--secondary" type="submit">
                {t('recovery.attribute')}
              </button>
            </form>
            <p className="identity-muted">{t('recovery.attributionNote')}</p>
          </Stack>
        </SurfaceCard>

        <SurfaceCard aria-labelledby="recovery-outreach-history-title">
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.attemptsEyebrow')}</p>
                <h2 id="recovery-outreach-history-title">{t('recovery.historyHeading')}</h2>
              </div>
              <StatusBadge tone="neutral">
                {formatNumber(locale, detail.attempts.length)}
              </StatusBadge>
            </div>
            {detail.attempts.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('recovery.historyLabel')}>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>{t('common.channel')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('recovery.column.queued')}</th>
                      <th>{t('recovery.column.message')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.attempts.map((attempt) => (
                      <tr key={attempt.id}>
                        <td data-label="#">{attempt.sequence}</td>
                        <td data-label={t('common.channel')}>
                          {enumLabel(locale, 'channel', attempt.channel)}
                        </td>
                        <td data-label={t('common.status')}>
                          <StatusBadge tone={statusTone(attempt.status)}>
                            {enumLabel(locale, 'attemptStatus', attempt.status)}
                          </StatusBadge>
                        </td>
                        <td data-label={t('recovery.column.queued')}>
                          {attempt.queuedAt ? formatDateTime(locale, attempt.queuedAt) : '—'}
                        </td>
                        <td data-label={t('recovery.column.message')}>
                          <code>{attempt.messageId ? shortId(attempt.messageId) : '—'}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('recovery.noAttemptsTitle')}
                description={t('recovery.noAttemptsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('recovery.timelineEyebrow')}</p>
                <h2>{t('recovery.evidenceHeading')}</h2>
              </div>
              <StatusBadge tone="neutral">{t('recovery.appendOnly')}</StatusBadge>
            </div>
            <ol className="detail-list">
              {detail.timeline.map((event, index) => (
                <li key={`${event.eventType}-${event.occurredAt}-${String(index)}`}>
                  <strong>
                    <code>{event.eventType}</code>
                  </strong>
                  <span>{formatDateTime(locale, event.occurredAt)}</span>
                </li>
              ))}
            </ol>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function TextField({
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
}: {
  id: string;
  name: string;
  label: string;
  value: number;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} type="number" min="0" defaultValue={value} />
    </div>
  );
}

function failureMessage(result: { kind: string }): MessageKey {
  if (result.kind === 'authentication_required') return 'common.message.signIn';
  if (result.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'recovery.unavailableDescription';
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['RECOVERED', 'DELIVERED', 'SENT'].includes(status)) return 'success';
  if (['FAILED', 'SUPPRESSED', 'CANCELLED'].includes(status)) return 'danger';
  if (['ELIGIBLE', 'ACTIVE', 'QUEUED', 'RESERVED'].includes(status)) return 'warning';
  return 'neutral';
}

function shortId(value: string) {
  return `${value.slice(0, 8)}…`;
}
