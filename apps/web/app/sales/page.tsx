import type { Metadata } from 'next';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatMoneyMinor, formatNumber, type Locale } from '../i18n/locale';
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
import {
  addSalesActivity,
  closeSalesOpportunity,
  completeSalesActivity,
  createSalesLead,
  createSalesOpportunity,
  moveSalesOpportunity,
  qualifySalesLead,
} from './actions';
import { PipelineBuilder } from './pipeline-builder';
import { platformRequest } from './platform-api';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('sales.title')} | ${t('shell.brand')}` };
}

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  pipeline_created: 'sales.done.pipelineCreated',
  lead_created: 'sales.done.leadCreated',
  qualification_updated: 'sales.done.qualificationUpdated',
  opportunity_created: 'sales.done.opportunityCreated',
  stage_updated: 'sales.done.stageUpdated',
  marked_won: 'sales.done.markedWon',
  marked_lost: 'sales.done.markedLost',
  activity_created: 'sales.done.activityCreated',
  activity_completed: 'sales.done.activityCompleted',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  failed: 'common.message.failed',
  waiting_approval: 'common.message.waitingApproval',
};

type Translator = (key: MessageKey, params?: Record<string, string | number>) => string;
export const dynamic = 'force-dynamic';

interface SalesDashboard {
  pipelines: readonly {
    id: string;
    name: string;
    description: string | null;
    isDefault: boolean;
    status: string;
    stages: readonly {
      id: string;
      name: string;
      position: number;
      probabilityBps: number;
      terminalKind: 'OPEN' | 'WON' | 'LOST';
    }[];
  }[];
  leads: readonly {
    id: string;
    customerId: string;
    customerName: string | null;
    ownerMembershipId: string | null;
    source: string;
    status: string;
    score: number;
    qualificationGrade: string;
    updatedAt: string;
  }[];
  opportunities: readonly {
    id: string;
    customerId: string;
    customerName: string | null;
    name: string;
    status: string;
    pipelineId: string;
    pipelineName: string;
    stageId: string;
    stageName: string;
    ownerMembershipId: string | null;
    currencyCode: string;
    expectedValueMinor: string;
    probabilityBps: number;
    expectedCloseDate: string | null;
    updatedAt: string;
  }[];
  activities: readonly {
    id: string;
    customerId: string;
    opportunityId: string | null;
    leadId: string | null;
    type: string;
    status: string;
    subject: string;
    dueAt: string | null;
    completedAt: string | null;
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function SalesPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const result = await platformRequest<SalesDashboard>('/v1/sales');
  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState title={t('sales.unavailableTitle')} description={failureMessage(result, t)} />
      </PageShell>
    );
  }

  const dashboard = result.data;
  const openOpportunities = dashboard.opportunities.filter((item) => item.status === 'OPEN');
  const qualifiedLeads = dashboard.leads.filter((item) =>
    ['QUALIFIED', 'CONVERTED'].includes(item.status),
  );
  const dueActivities = dashboard.activities.filter((item) => item.status === 'PLANNED');
  const openValueMinor = openOpportunities.reduce(
    (sum, item) => sum + Number(item.expectedValueMinor),
    0,
  );
  const weightedValueMinor = openOpportunities.reduce(
    (sum, item) =>
      sum + Math.round((Number(item.expectedValueMinor) * item.probabilityBps) / 10000),
    0,
  );

  return (
    <PageShell aria-labelledby="sales-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('sales.eyebrow')}
          title={<span id="sales-title">{t('sales.heading')}</span>}
          description={t('sales.intro')}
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
          <MetricCard label={t('sales.metric.pipelines')} value={dashboard.pipelines.length} />
          <MetricCard label={t('sales.metric.qualifiedLeads')} value={qualifiedLeads.length} />
          <MetricCard
            label={t('sales.metric.openPipeline')}
            value={formatNumber(locale, openValueMinor / 100)}
          />
          <MetricCard
            label={t('sales.metric.weighted')}
            value={formatNumber(locale, weightedValueMinor / 100)}
            detail={t('sales.metric.plannedActivities', { count: dueActivities.length })}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('sales.pipelineEyebrow')}</p>
                <h2>{t('sales.createPipelineHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('sales.tenantScoped')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('sales.pipelineNote')}</p>
            <PipelineBuilder />
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('sales.leadsEyebrow')}</p>
                <h2>{t('sales.qualifyHeading')}</h2>
              </div>
              <StatusBadge tone="success">{t('sales.crmLinked')}</StatusBadge>
            </div>
            <form action={createSalesLead} className="identity-form identity-form--inline">
              <div className="identity-field">
                <label htmlFor="sales-lead-customer">{t('sales.customerId')}</label>
                <input
                  id="sales-lead-customer"
                  name="customerId"
                  required
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
              </div>
              <div className="identity-field">
                <label htmlFor="sales-lead-source">{t('sales.leadSource')}</label>
                <input id="sales-lead-source" name="source" required defaultValue="manual" />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('sales.createLead')}
              </button>
            </form>
            <p className="identity-muted">{t('sales.leadNote')}</p>
            {dashboard.leads.length ? (
              <div className="identity-member-grid">
                {dashboard.leads.map((lead) => (
                  <article className="identity-member-card" key={lead.id}>
                    <div className="identity-card-heading">
                      <div>
                        <h3>{lead.customerName ?? <bdi>{lead.customerId}</bdi>}</h3>
                        <p className="identity-muted">
                          <bdi>{lead.source}</bdi>
                        </p>
                      </div>
                      <StatusBadge tone={leadTone(lead.status)}>
                        {enumLabel(locale, 'leadStatus', lead.status)}
                      </StatusBadge>
                    </div>
                    <div className="identity-role-list">
                      <StatusBadge tone="neutral">
                        {t('sales.scoreBadge', { score: lead.score })}
                      </StatusBadge>
                      <StatusBadge tone="info">
                        {enumLabel(locale, 'grade', lead.qualificationGrade)}
                      </StatusBadge>
                    </div>
                    {lead.status !== 'CONVERTED' ? (
                      <form
                        action={qualifySalesLead}
                        className="identity-form identity-form--compact"
                      >
                        <input type="hidden" name="leadId" value={lead.id} />
                        <div className="identity-form-grid">
                          <div className="identity-field">
                            <label htmlFor={`sales-lead-score-${lead.id}`}>
                              {t('sales.score')}
                            </label>
                            <input
                              id={`sales-lead-score-${lead.id}`}
                              name="score"
                              type="number"
                              min={0}
                              max={100}
                              defaultValue={lead.score}
                              required
                            />
                          </div>
                          <div className="identity-field">
                            <label htmlFor={`sales-lead-grade-${lead.id}`}>
                              {t('sales.grade')}
                            </label>
                            <select
                              id={`sales-lead-grade-${lead.id}`}
                              name="grade"
                              defaultValue={lead.qualificationGrade}
                            >
                              <option value="UNKNOWN">
                                {enumLabel(locale, 'grade', 'UNKNOWN')}
                              </option>
                              <option value="COLD">{enumLabel(locale, 'grade', 'COLD')}</option>
                              <option value="WARM">{enumLabel(locale, 'grade', 'WARM')}</option>
                              <option value="HOT">{enumLabel(locale, 'grade', 'HOT')}</option>
                            </select>
                          </div>
                          <div className="identity-field">
                            <label htmlFor={`sales-lead-status-${lead.id}`}>
                              {t('sales.qualification')}
                            </label>
                            <select
                              id={`sales-lead-status-${lead.id}`}
                              name="status"
                              defaultValue="QUALIFIED"
                            >
                              <option value="QUALIFYING">
                                {enumLabel(locale, 'leadStatus', 'QUALIFYING')}
                              </option>
                              <option value="QUALIFIED">
                                {enumLabel(locale, 'leadStatus', 'QUALIFIED')}
                              </option>
                              <option value="DISQUALIFIED">
                                {enumLabel(locale, 'leadStatus', 'DISQUALIFIED')}
                              </option>
                            </select>
                          </div>
                        </div>
                        <div className="identity-field">
                          <label htmlFor={`sales-lead-notes-${lead.id}`}>
                            {t('sales.qualificationNotes')}
                          </label>
                          <textarea id={`sales-lead-notes-${lead.id}`} name="notes" rows={2} />
                        </div>
                        <div className="identity-field">
                          <label htmlFor={`sales-lead-reason-${lead.id}`}>
                            {t('sales.disqualificationReason')}
                          </label>
                          <input id={`sales-lead-reason-${lead.id}`} name="reason" />
                        </div>
                        <button className="ds-button ds-button--secondary" type="submit">
                          {t('sales.updateQualification')}
                        </button>
                      </form>
                    ) : (
                      <p className="identity-muted">{t('sales.convertedNote')}</p>
                    )}
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('sales.noLeadsTitle')}
                description={t('sales.noLeadsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('sales.opportunitiesEyebrow')}</p>
                <h2>{t('sales.opportunitiesHeading')}</h2>
              </div>
              <StatusBadge tone="info">{t('sales.stageGuarded')}</StatusBadge>
            </div>
            {openStageOptions(dashboard).length ? (
              <form action={createSalesOpportunity} className="identity-form">
                <div className="identity-form-grid">
                  <Field
                    scope="opportunity"
                    name="customerId"
                    label={t('sales.customerId')}
                    required
                  />
                  <Field scope="opportunity" name="leadId" label={t('sales.leadIdOptional')} />
                  <Field
                    scope="opportunity"
                    name="name"
                    label={t('sales.opportunityName')}
                    required
                  />
                  <div className="identity-field">
                    <label htmlFor="sales-opportunity-stage">{t('sales.pipelineStage')}</label>
                    <select
                      id="sales-opportunity-stage"
                      name="pipelineStage"
                      required
                      defaultValue=""
                    >
                      <option value="" disabled>
                        {t('sales.selectOpenStage')}
                      </option>
                      {openStageOptions(dashboard).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Field
                    scope="opportunity"
                    name="currencyCode"
                    label={t('common.currency')}
                    value="EGP"
                    required
                    maxLength={3}
                  />
                  <Field
                    scope="opportunity"
                    name="expectedValueMinor"
                    label={t('sales.expectedValue')}
                    type="number"
                    value="0"
                    required
                  />
                  <Field
                    scope="opportunity"
                    name="expectedCloseDate"
                    label={t('sales.expectedClose')}
                    type="date"
                  />
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('sales.createOpportunity')}
                </button>
              </form>
            ) : (
              <EmptyState
                title={t('sales.createPipelineFirstTitle')}
                description={t('sales.createPipelineFirstDescription')}
              />
            )}

            {dashboard.opportunities.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table">
                  <thead>
                    <tr>
                      <th>{t('sales.column.opportunity')}</th>
                      <th>{t('sales.column.stage')}</th>
                      <th>{t('sales.column.value')}</th>
                      <th>{t('sales.column.probability')}</th>
                      <th>{t('sales.column.lifecycle')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dashboard.opportunities.map((opportunity) => (
                      <tr key={opportunity.id}>
                        <td data-label={t('sales.column.opportunity')}>
                          <strong>{opportunity.name}</strong>
                          <small className="identity-muted">
                            {opportunity.customerName ?? <bdi>{opportunity.customerId}</bdi>}
                          </small>
                        </td>
                        <td data-label={t('sales.column.stage')}>
                          <StatusBadge tone={opportunityTone(opportunity.status)}>
                            {opportunity.stageName}
                          </StatusBadge>
                        </td>
                        <td data-label={t('sales.column.value')}>
                          {formatMoneyMinor(
                            locale,
                            Number(opportunity.expectedValueMinor),
                            opportunity.currencyCode,
                          )}
                        </td>
                        <td data-label={t('sales.column.probability')}>
                          {formatNumber(locale, Math.round(opportunity.probabilityBps / 100))}%
                        </td>
                        <td data-label={t('sales.column.lifecycle')}>
                          {opportunity.status === 'OPEN' ? (
                            <OpportunityControls
                              opportunity={opportunity}
                              dashboard={dashboard}
                              locale={locale}
                              t={t}
                            />
                          ) : (
                            <StatusBadge tone={opportunityTone(opportunity.status)}>
                              {enumLabel(locale, 'opportunityStatus', opportunity.status)}
                            </StatusBadge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('sales.noOpportunitiesTitle')}
                description={t('sales.noOpportunitiesDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('sales.activitiesEyebrow')}</p>
                <h2>{t('sales.activitiesHeading')}</h2>
              </div>
              <StatusBadge tone="neutral">{t('sales.operationalFollowUp')}</StatusBadge>
            </div>
            <form action={addSalesActivity} className="identity-form">
              <div className="identity-form-grid">
                <Field scope="activity" name="customerId" label={t('sales.customerId')} required />
                <Field scope="activity" name="opportunityId" label={t('sales.opportunityId')} />
                <Field scope="activity" name="leadId" label={t('sales.leadId')} />
                <div className="identity-field">
                  <label htmlFor="sales-activity-type">{t('sales.activityType')}</label>
                  <select id="sales-activity-type" name="type" defaultValue="TASK">
                    <option value="TASK">{enumLabel(locale, 'activityType', 'TASK')}</option>
                    <option value="CALL">{enumLabel(locale, 'activityType', 'CALL')}</option>
                    <option value="EMAIL">{enumLabel(locale, 'activityType', 'EMAIL')}</option>
                    <option value="MEETING">{enumLabel(locale, 'activityType', 'MEETING')}</option>
                    <option value="NOTE">{enumLabel(locale, 'activityType', 'NOTE')}</option>
                  </select>
                </div>
                <Field scope="activity" name="subject" label={t('sales.subject')} required />
                <Field
                  scope="activity"
                  name="dueAt"
                  label={t('sales.dueAt')}
                  type="datetime-local"
                />
              </div>
              <div className="identity-field">
                <label htmlFor="sales-activity-body">{t('common.details')}</label>
                <textarea id="sales-activity-body" name="body" rows={2} />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('sales.addActivity')}
              </button>
            </form>

            {dashboard.activities.length ? (
              <div className="identity-member-grid">
                {dashboard.activities.map((activity) => (
                  <article className="identity-member-card" key={activity.id}>
                    <div className="identity-card-heading">
                      <div>
                        <h3>{activity.subject}</h3>
                        <p className="identity-muted">
                          {enumLabel(locale, 'activityType', activity.type)}
                          {activity.dueAt
                            ? ` · ${t('sales.dueDate', { date: formatDateTime(locale, activity.dueAt) })}`
                            : ''}
                        </p>
                      </div>
                      <StatusBadge tone={activity.status === 'DONE' ? 'success' : 'warning'}>
                        {enumLabel(locale, 'activityStatus', activity.status)}
                      </StatusBadge>
                    </div>
                    {activity.status === 'PLANNED' ? (
                      <form action={completeSalesActivity}>
                        <input type="hidden" name="activityId" value={activity.id} />
                        <button className="ds-button ds-button--secondary" type="submit">
                          {t('sales.markComplete')}
                        </button>
                      </form>
                    ) : null}
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('sales.noActivitiesTitle')}
                description={t('sales.noActivitiesDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function OpportunityControls({
  opportunity,
  dashboard,
  locale,
  t,
}: {
  opportunity: SalesDashboard['opportunities'][number];
  dashboard: SalesDashboard;
  locale: Locale;
  t: Translator;
}) {
  const pipeline = dashboard.pipelines.find((item) => item.id === opportunity.pipelineId);
  const openStages = pipeline?.stages.filter((stage) => stage.terminalKind === 'OPEN') ?? [];
  const terminalStages = pipeline?.stages.filter((stage) => stage.terminalKind !== 'OPEN') ?? [];
  return (
    <details>
      <summary>{t('common.update')}</summary>
      <Stack gap="compact">
        <form action={moveSalesOpportunity} className="identity-form identity-form--compact">
          <input type="hidden" name="opportunityId" value={opportunity.id} />
          <div className="identity-field">
            <label htmlFor={`sales-move-${opportunity.id}`}>{t('sales.openStage')}</label>
            <select
              id={`sales-move-${opportunity.id}`}
              name="stageId"
              defaultValue={opportunity.stageId}
            >
              {openStages.map((stage) => (
                <option key={stage.id} value={stage.id}>
                  {stage.name} · {formatNumber(locale, Math.round(stage.probabilityBps / 100))}%
                </option>
              ))}
            </select>
          </div>
          <div className="identity-field">
            <label htmlFor={`sales-move-reason-${opportunity.id}`}>{t('common.reason')}</label>
            <input id={`sales-move-reason-${opportunity.id}`} name="reason" />
          </div>
          <button className="ds-button ds-button--secondary" type="submit">
            {t('sales.moveStage')}
          </button>
        </form>
        {terminalStages.map((stage) => (
          <form
            action={closeSalesOpportunity}
            className="identity-form identity-form--compact"
            key={stage.id}
          >
            <input type="hidden" name="opportunityId" value={opportunity.id} />
            <input type="hidden" name="stageId" value={stage.id} />
            <input type="hidden" name="status" value={stage.terminalKind} />
            {stage.terminalKind === 'WON' ? (
              <div className="identity-field">
                <label htmlFor={`sales-won-order-${opportunity.id}`}>
                  {t('sales.wonOrderIdOptional')}
                </label>
                <input id={`sales-won-order-${opportunity.id}`} name="orderId" />
              </div>
            ) : (
              <div className="identity-field">
                <label htmlFor={`sales-loss-reason-${opportunity.id}`}>
                  {t('sales.lossReason')}
                </label>
                <input id={`sales-loss-reason-${opportunity.id}`} name="reason" required />
              </div>
            )}
            <button
              className={
                stage.terminalKind === 'LOST'
                  ? 'ds-button ds-button--danger'
                  : 'ds-button ds-button--primary'
              }
              type="submit"
            >
              {t(stage.terminalKind === 'WON' ? 'sales.markWon' : 'sales.markLost')}
            </button>
          </form>
        ))}
      </Stack>
    </details>
  );
}

function Field({
  scope,
  name,
  label,
  required: isRequired = false,
  type = 'text',
  value,
  maxLength,
}: {
  scope: string;
  name: string;
  label: string;
  required?: boolean;
  type?: string;
  value?: string;
  maxLength?: number;
}) {
  return (
    <div className="identity-field">
      <label htmlFor={`sales-${scope}-${name}`}>{label}</label>
      <input
        id={`sales-${scope}-${name}`}
        name={name}
        type={type}
        required={isRequired}
        defaultValue={value}
        {...(maxLength ? { maxLength } : {})}
      />
    </div>
  );
}

function openStageOptions(dashboard: SalesDashboard) {
  return dashboard.pipelines.flatMap((pipeline) =>
    pipeline.stages
      .filter((stage) => stage.terminalKind === 'OPEN')
      .map((stage) => ({
        value: `${pipeline.id}:${stage.id}`,
        label: `${pipeline.name} · ${stage.name} · ${String(Math.round(stage.probabilityBps / 100))}%`,
      })),
  );
}

function leadTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'QUALIFIED' || status === 'CONVERTED') return 'success';
  if (status === 'DISQUALIFIED') return 'danger';
  if (status === 'QUALIFYING') return 'warning';
  return 'neutral';
}

function opportunityTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'WON') return 'success';
  if (status === 'LOST') return 'danger';
  return 'info';
}

function failureMessage(result: { kind: string }, t: Translator): string {
  if (result.kind === 'authentication_required') return t('common.message.signIn');
  if (result.kind === 'configuration_error') return t('common.message.notConfigured');
  return t('sales.unavailableDescription');
}
