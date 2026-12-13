import type { Metadata } from 'next';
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
  cancelCampaign,
  createCampaign,
  createCampaignAudience,
  dispatchCampaignBatch,
  launchCampaign,
  pauseCampaign,
  requestCampaignApproval,
  resumeCampaign,
  scheduleCampaign,
  syncCampaignReceipts,
} from './actions';
import { platformRequest } from './platform-api';

export const metadata: Metadata = { title: 'Campaigns | Platform' };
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
  const { message } = await searchParams;
  const result = await platformRequest<CampaignsDashboard>('/v1/campaigns');
  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title="Campaigns workspace is unavailable"
          description={failureMessage(result)}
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
          eyebrow="CUSTOMER ENGAGEMENT"
          title={<span id="campaigns-title">Campaigns</span>}
          description="Consent-aware campaigns over canonical CRM audiences. Scheduling freezes an immutable recipient snapshot; launch, pause, resume and cancel are approval-gated; delivery goes through Messaging, never a parallel send backend."
          actions={
            <a className="ds-button ds-button--secondary" href="/customers">
              Customer 360
            </a>
          }
        />
        {message ? (
          <div className="identity-notice" role="status">
            {message}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard label="Audiences" value={dashboard.audiences.length} />
          <MetricCard label="Running campaigns" value={running.length} />
          <MetricCard
            label="Eligible recipients"
            value={eligible}
            detail={`${String(suppressed)} suppressed or skipped at freeze`}
          />
          <MetricCard label="Attributed conversions" value={conversions} />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">AUDIENCES</p>
                <h2>Create an audience</h2>
              </div>
              <StatusBadge tone="info">CRM-linked</StatusBadge>
            </div>
            <p className="identity-muted">
              Reference canonical CRM customers directly, a CRM segment, or both. Consent is not
              decided here: it is evaluated and frozen when a campaign is scheduled.
            </p>
            <form action={createCampaignAudience} className="identity-form">
              <div className="identity-form-grid">
                <Field id="campaign-audience-name" name="name" label="Audience name" required />
                <Field
                  id="campaign-audience-segment"
                  name="segmentId"
                  label="CRM segment ID (optional)"
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
              </div>
              <div className="identity-field">
                <label htmlFor="campaign-audience-customers">
                  CRM customer IDs (optional, comma or space separated)
                </label>
                <textarea id="campaign-audience-customers" name="customerIds" rows={3} />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                Create audience
              </button>
            </form>
            {dashboard.audiences.length ? (
              <div className="identity-role-list" aria-label="Audiences">
                {dashboard.audiences.map((audience) => (
                  <StatusBadge key={audience.id} tone="neutral">
                    {audience.name} · {audience.memberCount} members
                    {audience.segmentId ? ' · segment' : ''}
                  </StatusBadge>
                ))}
              </div>
            ) : (
              <EmptyState
                title="No audiences yet"
                description="Create an audience before drafting a campaign."
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">NEW CAMPAIGN</p>
                <h2>Draft a campaign</h2>
              </div>
              <StatusBadge tone="warning">Approval-gated launch</StatusBadge>
            </div>
            {dashboard.audiences.length ? (
              <form action={createCampaign} className="identity-form">
                <div className="identity-form-grid">
                  <Field id="campaign-name" name="name" label="Campaign name" required />
                  <div className="identity-field">
                    <label htmlFor="campaign-audience">Audience</label>
                    <select id="campaign-audience" name="audienceId" required>
                      {dashboard.audiences.map((audience) => (
                        <option key={audience.id} value={audience.id}>
                          {audience.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="campaign-channel">Channel</label>
                    <select id="campaign-channel" name="channel" defaultValue="WHATSAPP">
                      {CHANNELS.map((channel) => (
                        <option key={channel} value={channel}>
                          {channel}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Field
                    id="campaign-template"
                    name="templateId"
                    label="Message template ID (optional)"
                    placeholder="00000000-0000-0000-0000-000000000000"
                  />
                  <Field
                    id="campaign-timezone"
                    name="timezone"
                    label="Timezone"
                    defaultValue="Africa/Cairo"
                    required
                  />
                  <Field
                    id="campaign-window-start"
                    name="sendWindowStart"
                    label="Send window start"
                    type="time"
                    defaultValue="09:00"
                    required
                  />
                  <Field
                    id="campaign-window-end"
                    name="sendWindowEnd"
                    label="Send window end"
                    type="time"
                    defaultValue="21:00"
                    required
                  />
                  <NumberField
                    id="campaign-batch"
                    name="batchSize"
                    label="Batch size"
                    value={100}
                    min={1}
                  />
                  <NumberField
                    id="campaign-rate"
                    name="rateLimitPerMinute"
                    label="Rate limit / minute"
                    value={60}
                    min={1}
                  />
                  <NumberField
                    id="campaign-attribution"
                    name="attributionWindowHours"
                    label="Attribution window (hours)"
                    value={168}
                    min={1}
                  />
                  <NumberField
                    id="campaign-cost"
                    name="costPerRecipientMinor"
                    label="Cost per recipient (minor units)"
                    value={0}
                    min={0}
                  />
                  <Field
                    id="campaign-currency"
                    name="currencyCode"
                    label="Currency"
                    defaultValue="EGP"
                    required
                  />
                </div>
                <div className="identity-field">
                  <label htmlFor="campaign-body">Message</label>
                  <textarea id="campaign-body" name="messageBody" rows={4} required />
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  Create draft
                </button>
              </form>
            ) : (
              <EmptyState
                title="No audience available"
                description="Create an audience first, then draft the campaign."
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">CAMPAIGNS</p>
                <h2>Schedule, launch and monitor</h2>
              </div>
              <StatusBadge tone="info">Tenant scoped</StatusBadge>
            </div>
            <p className="identity-muted">
              Scheduling freezes recipients with their consent decision. Only explicit opt-ins with
              a dispatchable Messaging conversation are eligible; everyone else is recorded as
              suppressed or skipped. Launch, pause, resume and cancel need an approved approval ID
              from a second operator.
            </p>
            {dashboard.campaigns.length ? (
              <div className="identity-member-grid">
                {dashboard.campaigns.map((campaign) => (
                  <article className="identity-member-card" key={campaign.id}>
                    <div className="identity-card-heading">
                      <div>
                        <h3>{campaign.name}</h3>
                        <p className="identity-muted">
                          {campaign.channel} · {campaign.audienceName} · {campaign.timezone}{' '}
                          {campaign.sendWindowStart.slice(0, 5)}–
                          {campaign.sendWindowEnd.slice(0, 5)}
                        </p>
                      </div>
                      <StatusBadge tone={statusTone(campaign.status)}>
                        {campaign.status}
                      </StatusBadge>
                    </div>
                    <div className="identity-role-list">
                      <StatusBadge tone="neutral">
                        {campaign.eligibleRecipients}/{campaign.totalRecipients} eligible
                      </StatusBadge>
                      <StatusBadge tone="warning">
                        {campaign.suppressedRecipients} excluded
                      </StatusBadge>
                      <StatusBadge tone="info">{campaign.queuedCount} queued</StatusBadge>
                      <StatusBadge tone="success">{campaign.deliveredCount} delivered</StatusBadge>
                      <StatusBadge tone="success">{campaign.readCount} read</StatusBadge>
                      <StatusBadge tone="danger">{campaign.failedCount} failed</StatusBadge>
                      <StatusBadge tone="neutral">{campaign.pendingCount} pending</StatusBadge>
                      <StatusBadge tone="info">{campaign.conversions} conversions</StatusBadge>
                    </div>
                    {campaign.scheduledAt ? (
                      <p className="identity-muted">
                        Scheduled {formatDate(campaign.scheduledAt)}
                        {campaign.runStatus ? ` · run ${campaign.runStatus}` : ''}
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
                          label="Launch time"
                          type="datetime-local"
                          required
                        />
                        <button className="ds-button ds-button--primary" type="submit">
                          Freeze audience &amp; schedule
                        </button>
                      </form>
                    ) : null}

                    {['SCHEDULED', 'RUNNING', 'PAUSED'].includes(campaign.status) ? (
                      <>
                        <form
                          action={requestCampaignApproval}
                          className="identity-form identity-form--compact"
                        >
                          <input type="hidden" name="campaignId" value={campaign.id} />
                          <div className="identity-field">
                            <label htmlFor={`campaign-approval-operation-${campaign.id}`}>
                              Request approval for
                            </label>
                            <select
                              id={`campaign-approval-operation-${campaign.id}`}
                              name="operation"
                              defaultValue={
                                campaign.status === 'SCHEDULED'
                                  ? 'launch'
                                  : campaign.status === 'PAUSED'
                                    ? 'resume'
                                    : 'pause'
                              }
                            >
                              <option value="launch">Launch</option>
                              <option value="pause">Pause</option>
                              <option value="resume">Resume</option>
                              <option value="cancel">Cancel</option>
                            </select>
                          </div>
                          <button className="ds-button ds-button--secondary" type="submit">
                            Request approval
                          </button>
                        </form>
                        <div className="identity-form-grid">
                          {campaign.status === 'SCHEDULED' ? (
                            <OperationForm
                              campaignId={campaign.id}
                              action={launchCampaign}
                              label="Launch with approval ID"
                            />
                          ) : null}
                          {campaign.status === 'RUNNING' ? (
                            <>
                              <OperationForm
                                campaignId={campaign.id}
                                action={dispatchCampaignBatch}
                                label="Dispatch next batch"
                                approval={false}
                              />
                              <OperationForm
                                campaignId={campaign.id}
                                action={pauseCampaign}
                                label="Pause with approval ID"
                              />
                            </>
                          ) : null}
                          {campaign.status === 'PAUSED' ? (
                            <OperationForm
                              campaignId={campaign.id}
                              action={resumeCampaign}
                              label="Resume with approval ID"
                            />
                          ) : null}
                          <OperationForm
                            campaignId={campaign.id}
                            action={cancelCampaign}
                            label="Cancel with approval ID"
                          />
                          <OperationForm
                            campaignId={campaign.id}
                            action={syncCampaignReceipts}
                            label="Sync receipts"
                            approval={false}
                          />
                        </div>
                      </>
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
                          label="Commerce order ID to attribute"
                          placeholder="00000000-0000-0000-0000-000000000000"
                          required
                        />
                        <button className="ds-button ds-button--secondary" type="submit">
                          Attribute conversion
                        </button>
                      </form>
                    ) : null}
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState
                title="No campaigns yet"
                description="Draft a campaign above, then freeze its audience by scheduling it."
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">SUPPRESSION</p>
                <h2>Suppress a customer</h2>
              </div>
              <StatusBadge tone="warning">Consent first</StatusBadge>
            </div>
            <p className="identity-muted">
              Campaign suppression sits on top of canonical CRM communication preferences. A
              suppressed customer is excluded at freeze and again at dispatch.
            </p>
            <form action={addCampaignSuppression} className="identity-form identity-form--inline">
              <Field
                id="campaign-suppression-customer"
                name="customerId"
                label="CRM customer ID"
                placeholder="00000000-0000-0000-0000-000000000000"
                required
              />
              <div className="identity-field">
                <label htmlFor="campaign-suppression-channel">Channel</label>
                <select id="campaign-suppression-channel" name="channel" defaultValue="WHATSAPP">
                  {CHANNELS.map((channel) => (
                    <option key={channel} value={channel}>
                      {channel}
                    </option>
                  ))}
                </select>
              </div>
              <Field id="campaign-suppression-reason" name="reason" label="Reason" required />
              <button className="ds-button ds-button--secondary" type="submit">
                Suppress
              </button>
            </form>
            {dashboard.suppressions.length ? (
              <div className="identity-role-list" aria-label="Active suppressions">
                {dashboard.suppressions.map((suppression) => (
                  <StatusBadge key={suppression.id} tone="warning">
                    {suppression.customerName ?? suppression.customerId} · {suppression.channel} ·{' '}
                    {suppression.reason}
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
  approval = true,
}: {
  campaignId: string;
  action: (formData: FormData) => Promise<void>;
  label: string;
  approval?: boolean;
}) {
  return (
    <form action={action} className="identity-form identity-form--compact">
      <input type="hidden" name="campaignId" value={campaignId} />
      {approval ? (
        <Field
          id={`campaign-approval-${label}-${campaignId}`}
          name="approvalId"
          label="Approval ID"
          placeholder="Approved by a second operator"
          required
        />
      ) : null}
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

function failureMessage(result: { kind: string; detail?: string }): string {
  if (result.kind === 'authentication_required') return 'Sign in and select an organization first.';
  if (result.kind === 'configuration_error') return 'The server API is not configured.';
  return result.detail ?? 'The Campaigns API could not load this workspace.';
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}
