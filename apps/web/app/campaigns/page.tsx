import type { Metadata } from 'next';
import { enumLabel } from '../i18n/enums';
import { formatDateTime } from '../i18n/locale';
import { translatePlural, type MessageKey } from '../i18n/messages';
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
import {
  addCampaignSuppression,
  attributeCampaignConversion,
  createCampaign,
  createCampaignAudience,
  dispatchCampaignBatch,
  scheduleCampaign,
  syncCampaignReceipts,
} from './actions';
import { CampaignOperationButton } from './campaign-operation';
import { platformRequest } from './platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('campaigns.title')} | ${t('shell.brand')}` };
}

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  audience_created: 'campaigns.done.audienceCreated',
  draft_created: 'campaigns.done.draftCreated',
  suppressed: 'campaigns.done.suppressed',
  scheduled: 'campaigns.done.scheduled',
  batch_sent: 'campaigns.done.batchSent',
  receipts_synced: 'campaigns.done.receiptsSynced',
  attributed: 'campaigns.done.attributed',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};
export const dynamic = 'force-dynamic';

interface CampaignsDashboard {
  audiences: readonly {
    id: string;
    name: string;
    description: string | null;
    segmentId: string | null;
    status: string;
    memberCount: number;
  }[];
  campaigns: readonly {
    id: string;
    audienceId: string;
    audienceName: string;
    name: string;
    channel: string;
    status: string;
    timezone: string;
    sendWindowStart: string;
    sendWindowEnd: string;
    batchSize: number;
    rateLimitPerMinute: number;
    scheduledAt: string | null;
    runStatus: string | null;
    totalRecipients: number;
    eligibleRecipients: number;
    suppressedRecipients: number;
    queuedCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    pendingCount: number;
    conversions: number;
    attributedValueMinor: string;
  }[];
  suppressions: readonly {
    id: string;
    customerId: string;
    customerName: string | null;
    channel: string;
    reason: string;
    expiresAt: string | null;
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

const CHANNELS = ['WHATSAPP', 'EMAIL', 'MESSENGER', 'INSTAGRAM'] as const;

export default async function CampaignsPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const result = await platformRequest<CampaignsDashboard>('/v1/campaigns');
  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('campaigns.unavailableTitle')}
          description={failureMessage(result, t)}
        />
      </PageShell>
    );
  }

  const dashboard = result.data;
  const running = dashboard.campaigns.filter((item) => item.status === 'RUNNING');
  const eligible = dashboard.campaigns.reduce((sum, item) => sum + item.eligibleRecipients, 0);
  const suppressed = dashboard.campaigns.reduce((sum, item) => sum + item.suppressedRecipients, 0);
  const conversions = dashboard.campaigns.reduce((sum, item) => sum + item.conversions, 0);

  return (
    <PageShell aria-labelledby="campaigns-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('campaigns.eyebrow')}
          title={<span id="campaigns-title">{t('campaigns.title')}</span>}
          description={t('campaigns.intro')}
          actions={
            <a className="ds-button ds-button--secondary" href="/customers">
              {t('common.customer360')}
            </a>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard label={t('campaigns.metric.audiences')} value={dashboard.audiences.length} />
          <MetricCard label={t('campaigns.metric.running')} value={running.length} />
          <MetricCard
            label={t('campaigns.metric.eligible')}
            value={eligible}
            detail={t('campaigns.metric.suppressedDetail', { count: suppressed })}
          />
          <MetricCard label={t('campaigns.metric.conversions')} value={conversions} />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('campaigns.audiencesEyebrow')}</p>
                <h2>{t('campaigns.createAudienceHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('campaigns.crmLinked')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('campaigns.audienceNote')}</p>
            <form action={createCampaignAudience} className="identity-form">
              <div className="identity-form-grid">
                <Field
                  id="campaign-audience-name"
                  name="name"
                  label={t('campaigns.audienceName')}
                  required
                />
                <Field
                  id="campaign-audience-segment"
                  name="segmentId"
                  label={t('campaigns.segmentIdOptional')}
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
              </div>
              <div className="identity-field">
                <label htmlFor="campaign-audience-customers">
                  {t('campaigns.customerIdsOptional')}
                </label>
                <textarea id="campaign-audience-customers" name="customerIds" rows={3} />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('campaigns.createAudience')}
              </button>
            </form>
            {dashboard.audiences.length ? (
              <div className="identity-role-list" aria-label={t('campaigns.audiencesLabel')}>
                {dashboard.audiences.map((audience) => (
                  <StatusBadge key={audience.id} tone="neutral">
                    {audience.name} ·{' '}
                    {translatePlural(locale, 'campaigns.membersCount', audience.memberCount)}
                    {audience.segmentId ? ` · ${t('campaigns.segmentSuffix')}` : ''}
                  </StatusBadge>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('campaigns.noAudiencesTitle')}
                description={t('campaigns.noAudiencesDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('campaigns.newEyebrow')}</p>
                <h2>{t('campaigns.draftHeading')}</h2>
              </div>
              <StatusBadge tone="warning">{t('campaigns.needsApproval')}</StatusBadge>
            </div>
            {dashboard.audiences.length ? (
              <form action={createCampaign} className="identity-form">
                <div className="identity-form-grid">
                  <Field
                    id="campaign-name"
                    name="name"
                    label={t('campaigns.campaignName')}
                    required
                  />
                  <div className="identity-field">
                    <label htmlFor="campaign-audience">{t('campaigns.audience')}</label>
                    <select id="campaign-audience" name="audienceId" required>
                      {dashboard.audiences.map((audience) => (
                        <option key={audience.id} value={audience.id}>
                          {audience.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="campaign-channel">{t('common.channel')}</label>
                    <select id="campaign-channel" name="channel" defaultValue="WHATSAPP">
                      {CHANNELS.map((channel) => (
                        <option key={channel} value={channel}>
                          {enumLabel(locale, 'channel', channel)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Field
                    id="campaign-template"
                    name="templateId"
                    label={t('campaigns.templateIdOptional')}
                    placeholder="00000000-0000-0000-0000-000000000000"
                  />
                  <Field
                    id="campaign-timezone"
                    name="timezone"
                    label={t('campaigns.timezone')}
                    defaultValue="Africa/Cairo"
                    required
                  />
                  <Field
                    id="campaign-window-start"
                    name="sendWindowStart"
                    label={t('campaigns.sendWindowStart')}
                    type="time"
                    defaultValue="09:00"
                    required
                  />
                  <Field
                    id="campaign-window-end"
                    name="sendWindowEnd"
                    label={t('campaigns.sendWindowEnd')}
                    type="time"
                    defaultValue="21:00"
                    required
                  />
                  <NumberField
                    id="campaign-batch"
                    name="batchSize"
                    label={t('campaigns.batchSize')}
                    value={100}
                    min={1}
                  />
                  <NumberField
                    id="campaign-rate"
                    name="rateLimitPerMinute"
                    label={t('campaigns.rateLimit')}
                    value={60}
                    min={1}
                  />
                  <NumberField
                    id="campaign-attribution"
                    name="attributionWindowHours"
                    label={t('campaigns.attributionWindow')}
                    value={168}
                    min={1}
                  />
                  <NumberField
                    id="campaign-cost"
                    name="costPerRecipientMinor"
                    label={t('campaigns.costPerRecipient')}
                    value={0}
                    min={0}
                  />
                  <Field
                    id="campaign-currency"
                    name="currencyCode"
                    label={t('common.currency')}
                    defaultValue="EGP"
                    required
                  />
                </div>
                <div className="identity-field">
                  <label htmlFor="campaign-body">{t('campaigns.message')}</label>
                  <textarea id="campaign-body" name="messageBody" rows={4} required />
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('campaigns.createDraft')}
                </button>
              </form>
            ) : (
              <EmptyState
                title={t('campaigns.noAudienceTitle')}
                description={t('campaigns.noAudienceDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('campaigns.listEyebrow')}</p>
                <h2>{t('campaigns.listHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('campaigns.tenantScoped')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('campaigns.listNote')}</p>
            {dashboard.campaigns.length ? (
              <div className="identity-member-grid">
                {dashboard.campaigns.map((campaign) => (
                  <article className="identity-member-card" key={campaign.id}>
                    <div className="identity-card-heading">
                      <div>
                        <h3>{campaign.name}</h3>
                        <p className="identity-muted">
                          {enumLabel(locale, 'channel', campaign.channel)} · {campaign.audienceName}{' '}
                          · <bdi>{campaign.timezone}</bdi>{' '}
                          <bdi>
                            {campaign.sendWindowStart.slice(0, 5)}–
                            {campaign.sendWindowEnd.slice(0, 5)}
                          </bdi>
                        </p>
                      </div>
                      <StatusBadge tone={statusTone(campaign.status)}>
                        {enumLabel(locale, 'campaignStatus', campaign.status)}
                      </StatusBadge>
                    </div>
                    <div className="identity-role-list">
                      <StatusBadge tone="neutral">
                        {t('campaigns.eligibleBadge', {
                          eligible: campaign.eligibleRecipients,
                          total: campaign.totalRecipients,
                        })}
                      </StatusBadge>
                      <StatusBadge tone="warning">
                        {t('campaigns.excludedBadge', { count: campaign.suppressedRecipients })}
                      </StatusBadge>
                      <StatusBadge tone="info">
                        {t('campaigns.queuedBadge', { count: campaign.queuedCount })}
                      </StatusBadge>
                      <StatusBadge tone="success">
                        {t('campaigns.deliveredBadge', { count: campaign.deliveredCount })}
                      </StatusBadge>
                      <StatusBadge tone="success">
                        {t('campaigns.readBadge', { count: campaign.readCount })}
                      </StatusBadge>
                      <StatusBadge tone="danger">
                        {t('campaigns.failedBadge', { count: campaign.failedCount })}
                      </StatusBadge>
                      <StatusBadge tone="neutral">
                        {t('campaigns.pendingBadge', { count: campaign.pendingCount })}
                      </StatusBadge>
                      <StatusBadge tone="info">
                        {t('campaigns.conversionsBadge', { count: campaign.conversions })}
                      </StatusBadge>
                    </div>
                    {campaign.scheduledAt ? (
                      <p className="identity-muted">
                        {t('campaigns.scheduledAt', {
                          date: formatDateTime(locale, campaign.scheduledAt),
                        })}
                        {campaign.runStatus
                          ? ` · ${t('campaigns.runStatus', { status: enumLabel(locale, 'runStatus', campaign.runStatus) })}`
                          : ''}
                      </p>
                    ) : null}

                    {campaign.status === 'DRAFT' ? (
                      <form
                        action={scheduleCampaign}
                        className="identity-form identity-form--compact"
                      >
                        <input type="hidden" name="campaignId" value={campaign.id} />
                        <Field
                          id={`campaign-schedule-${campaign.id}`}
                          name="scheduledAt"
                          label={t('campaigns.launchTime')}
                          type="datetime-local"
                          required
                        />
                        <button className="ds-button ds-button--primary" type="submit">
                          {t('campaigns.freezeSchedule')}
                        </button>
                      </form>
                    ) : null}

                    {['SCHEDULED', 'RUNNING', 'PAUSED'].includes(campaign.status) ? (
                      <div className="identity-form-grid">
                        {campaign.status === 'SCHEDULED' ? (
                          <CampaignOperationButton campaignId={campaign.id} operation="launch" />
                        ) : null}
                        {campaign.status === 'RUNNING' ? (
                          <>
                            <OperationForm
                              campaignId={campaign.id}
                              action={dispatchCampaignBatch}
                              label={t('campaigns.sendNextBatch')}
                            />
                            <CampaignOperationButton campaignId={campaign.id} operation="pause" />
                          </>
                        ) : null}
                        {campaign.status === 'PAUSED' ? (
                          <CampaignOperationButton campaignId={campaign.id} operation="resume" />
                        ) : null}
                        <CampaignOperationButton campaignId={campaign.id} operation="cancel" />
                        <OperationForm
                          campaignId={campaign.id}
                          action={syncCampaignReceipts}
                          label={t('campaigns.refreshDelivery')}
                        />
                      </div>
                    ) : null}

                    {['RUNNING', 'PAUSED', 'COMPLETED'].includes(campaign.status) ? (
                      <form
                        action={attributeCampaignConversion}
                        className="identity-form identity-form--compact"
                      >
                        <input type="hidden" name="campaignId" value={campaign.id} />
                        <Field
                          id={`campaign-order-${campaign.id}`}
                          name="orderId"
                          label={t('campaigns.orderIdToAttribute')}
                          placeholder="00000000-0000-0000-0000-000000000000"
                          required
                        />
                        <button className="ds-button ds-button--secondary" type="submit">
                          {t('campaigns.attributeConversion')}
                        </button>
                      </form>
                    ) : null}
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('campaigns.noCampaignsTitle')}
                description={t('campaigns.noCampaignsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('campaigns.suppressionEyebrow')}</p>
                <h2>{t('campaigns.suppressHeading')}</h2>
              </div>
              <StatusBadge tone="warning">{t('campaigns.consentFirst')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('campaigns.suppressionNote')}</p>
            <form action={addCampaignSuppression} className="identity-form identity-form--inline">
              <Field
                id="campaign-suppression-customer"
                name="customerId"
                label={t('campaigns.customerId')}
                placeholder="00000000-0000-0000-0000-000000000000"
                required
              />
              <div className="identity-field">
                <label htmlFor="campaign-suppression-channel">{t('common.channel')}</label>
                <select id="campaign-suppression-channel" name="channel" defaultValue="WHATSAPP">
                  {CHANNELS.map((channel) => (
                    <option key={channel} value={channel}>
                      {enumLabel(locale, 'channel', channel)}
                    </option>
                  ))}
                </select>
              </div>
              <Field
                id="campaign-suppression-reason"
                name="reason"
                label={t('common.reason')}
                required
              />
              <button className="ds-button ds-button--secondary" type="submit">
                {t('campaigns.suppress')}
              </button>
            </form>
            {dashboard.suppressions.length ? (
              <div className="identity-role-list" aria-label={t('campaigns.suppressionsLabel')}>
                {dashboard.suppressions.map((suppression) => (
                  <StatusBadge key={suppression.id} tone="warning">
                    {suppression.customerName ?? <bdi>{suppression.customerId}</bdi>} ·{' '}
                    {enumLabel(locale, 'channel', suppression.channel)} · {suppression.reason}
                  </StatusBadge>
                ))}
              </div>
            ) : null}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function OperationForm({
  campaignId,
  action,
  label,
}: {
  campaignId: string;
  action: (formData: FormData) => Promise<void>;
  label: string;
}) {
  return (
    <form action={action} className="identity-form identity-form--compact">
      <input type="hidden" name="campaignId" value={campaignId} />
      <button className="ds-button ds-button--secondary" type="submit">
        {label}
      </button>
    </form>
  );
}

function Field({
  id,
  name,
  label,
  type = 'text',
  required = false,
  defaultValue,
  placeholder,
}: {
  id: string;
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  defaultValue?: string;
  placeholder?: string;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type={type}
        required={required}
        defaultValue={defaultValue}
        placeholder={placeholder}
      />
    </div>
  );
}

function NumberField({
  id,
  name,
  label,
  value,
  min,
}: {
  id: string;
  name: string;
  label: string;
  value: number;
  min: number;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} name={name} type="number" defaultValue={value} min={min} required />
    </div>
  );
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'RUNNING' || status === 'COMPLETED') return 'success';
  if (status === 'PAUSED' || status === 'SCHEDULED') return 'warning';
  if (status === 'CANCELLED') return 'danger';
  return 'neutral';
}

function failureMessage(result: { kind: string }, t: (key: MessageKey) => string): string {
  if (result.kind === 'authentication_required') return t('common.message.signIn');
  if (result.kind === 'configuration_error') return t('common.message.notConfigured');
  return t('campaigns.unavailableDescription');
}
