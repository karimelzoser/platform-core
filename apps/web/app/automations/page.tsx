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
import { ApprovalActionForm } from '../approval-action-form';
import { createAutomation, publishAutomation, setAutomationEnabled } from './actions';
import { platformRequest, type PlatformApiResult } from './platform-api';
import { AutomationTestRunForm } from './test-run-form';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatNumber } from '../i18n/locale';
import type { MessageKey, MessageParams } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

type T = (key: MessageKey, params?: MessageParams) => string;

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  draft_saved: 'automations.message.draftSaved',
  draft_saved_problems: 'automations.message.draftSavedProblems',
  turned_on: 'automations.message.turnedOn',
  turned_off: 'automations.message.turnedOff',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('automations.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface AutomationsDashboard {
  automations: readonly {
    automationId: string;
    name: string;
    description: string | null;
    status: string;
    draftTriggerEventType: string;
    currentVersionNumber: number | null;
    currentVersionTriggerEventType: string | null;
    updatedAt: string;
  }[];
  runs: readonly {
    runId: string;
    automationName: string;
    versionNumber: number;
    triggerEventType: string;
    status: string;
    lastError: string | null;
    startedAt: string;
    finishedAt: string | null;
  }[];
}

interface Catalog {
  triggers: readonly {
    eventType: string;
    label: string;
    fields: readonly { name: string; label: string; type: string; values?: string[] }[];
  }[];
  actions: readonly { key: string; label: string; risk: string }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

const OPERATORS: readonly (readonly [string, MessageKey])[] = [
  ['equals', 'automations.operator.equals'],
  ['not_equals', 'automations.operator.notEquals'],
  ['greater_than', 'automations.operator.greaterThan'],
  ['greater_than_or_equal', 'automations.operator.greaterThanOrEqual'],
  ['less_than', 'automations.operator.lessThan'],
  ['less_than_or_equal', 'automations.operator.lessThanOrEqual'],
  ['contains', 'automations.operator.contains'],
  ['is_set', 'automations.operator.isSet'],
  ['is_empty', 'automations.operator.isEmpty'],
];

/* Raw API detail is never echoed; catalog trigger/action labels are API
 * data shown as returned (see docs/UX_I18N.md). */
function failureMessage(result: PlatformApiResult<unknown>, t: T): string {
  if (result.kind === 'authentication_required') return t('common.message.signIn');
  if (result.kind === 'configuration_error') return t('common.message.notConfigured');
  return t('common.message.failed');
}

type AutomationSummary = AutomationsDashboard['automations'][number];

/**
 * Typed synthetic-value fields for one test-run, built from the trigger's
 * catalog fields. Id fields start with example ids so a first test works
 * without hunting for a real record; every value here is test data only.
 */
function TestRunFields({
  automation,
  source,
  triggerEventType,
  catalog,
  allowSourceChoice,
  t,
}: {
  automation: AutomationSummary;
  source: 'draft' | 'published';
  triggerEventType: string;
  catalog: Catalog;
  allowSourceChoice: boolean;
  t: T;
}) {
  const trigger = catalog.triggers.find((entry) => entry.eventType === triggerEventType);
  const idPrefix = `test-${automation.automationId}-${source}`;
  return (
    <AutomationTestRunForm>
      <input type="hidden" name="automationId" value={automation.automationId} />
      <input type="hidden" name="triggerEventType" value={triggerEventType} />
      {allowSourceChoice ? (
        <div className="identity-field">
          <label htmlFor={`${idPrefix}-source`}>{t('automations.test.whichVersion')}</label>
          <select id={`${idPrefix}-source`} name="source" defaultValue="draft">
            <option value="draft">{t('automations.test.draft')}</option>
            <option value="published">{t('automations.test.published')}</option>
          </select>
        </div>
      ) : (
        <input type="hidden" name="source" value={source} />
      )}
      <p className="identity-muted">
        {t(source === 'draft' ? 'automations.test.introDraft' : 'automations.test.introPublished', {
          trigger: trigger ? t('automations.test.triggerSuffix', { label: trigger.label }) : '',
        })}
      </p>
      <div className="identity-form-grid">
        {(trigger?.fields ?? []).map((field, index) => {
          const fieldId = `${idPrefix}-${field.name}`;
          const exampleId = `aaaaaaaa-0000-0000-0000-${String(901 + index).padStart(12, '0')}`;
          return (
            <div className="identity-field" key={field.name}>
              <label htmlFor={fieldId}>
                {t('automations.test.fieldLabel', { label: field.label, name: field.name })}
              </label>
              {field.values ? (
                <select id={fieldId} name={`value:${field.name}`} defaultValue="">
                  <option value="">{t('automations.test.empty')}</option>
                  {field.values.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              ) : field.type === 'boolean' ? (
                <select id={fieldId} name={`value:${field.name}`} defaultValue="">
                  <option value="">{t('automations.test.empty')}</option>
                  <option value="true">{t('automations.test.yes')}</option>
                  <option value="false">{t('automations.test.no')}</option>
                </select>
              ) : (
                <input
                  id={fieldId}
                  name={`value:${field.name}`}
                  type={field.type === 'number' ? 'number' : 'text'}
                  defaultValue={field.name.endsWith('Id') ? exampleId : ''}
                />
              )}
            </div>
          );
        })}
      </div>
    </AutomationTestRunForm>
  );
}

export default async function AutomationsPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [dashboardResult, catalogResult] = await Promise.all([
    platformRequest<AutomationsDashboard>('/v1/automations'),
    platformRequest<Catalog>('/v1/automations/catalog'),
  ]);
  if (dashboardResult.kind !== 'success' || catalogResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('automations.unavailableTitle')}
          description={failureMessage(
            dashboardResult.kind !== 'success' ? dashboardResult : catalogResult,
            t,
          )}
        />
      </PageShell>
    );
  }
  const dashboard = dashboardResult.data;
  const catalog = catalogResult.data;
  const on = dashboard.automations.filter((item) => item.status === 'ENABLED');
  const waitingApproval = dashboard.runs.filter((run) => run.status === 'WAITING_APPROVAL');
  const allFields = catalog.triggers.flatMap((trigger) =>
    trigger.fields.map((field) => ({
      value: field.name,
      label: `${trigger.label} — ${field.label} (${field.name})`,
    })),
  );
  const targetFields = catalog.triggers.flatMap((trigger) =>
    trigger.fields
      .filter((field) => field.name.startsWith('event.') && field.name.endsWith('Id'))
      .map((field) => ({
        value: field.name,
        label: `${trigger.label} — ${field.label} (${field.name})`,
      })),
  );

  return (
    <PageShell aria-labelledby="automations-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('automations.eyebrow')}
          title={<span id="automations-title">{t('automations.title')}</span>}
          description={t('automations.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard
            label={t('automations.title')}
            value={formatNumber(locale, dashboard.automations.length)}
          />
          <MetricCard
            label={t('automations.metricTurnedOn')}
            value={formatNumber(locale, on.length)}
          />
          <MetricCard
            label={t('automations.metricRecentRuns')}
            value={formatNumber(locale, dashboard.runs.length)}
          />
          <MetricCard
            label={t('automations.metricWaiting')}
            value={formatNumber(locale, waitingApproval.length)}
            detail={t('automations.metricWaitingDetail')}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('automations.newEyebrow')}</p>
                <h2>{t('automations.buildTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('automations.publishNeedsApproval')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('automations.buildHelp')}</p>
            <form action={createAutomation} className="identity-form">
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="automation-name">{t('automations.name')}</label>
                  <input id="automation-name" name="name" required maxLength={240} />
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-trigger">{t('automations.whenThisHappens')}</label>
                  <select id="automation-trigger" name="triggerEventType" required>
                    {catalog.triggers.map((trigger) => (
                      <option key={trigger.eventType} value={trigger.eventType}>
                        {trigger.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {[1, 2].map((index) => (
                <div className="identity-form-grid" key={index}>
                  <div className="identity-field">
                    <label htmlFor={`automation-condition-field-${String(index)}`}>
                      {t('automations.conditionLabel', { index })}
                    </label>
                    <select
                      id={`automation-condition-field-${String(index)}`}
                      name={`conditionField${String(index)}`}
                    >
                      <option value="">{t('automations.noCondition')}</option>
                      {allFields.map((field) => (
                        <option
                          key={`${String(index)}-${field.value}-${field.label}`}
                          value={field.value}
                        >
                          {field.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor={`automation-condition-operator-${String(index)}`}>
                      {t('automations.comparison')}
                    </label>
                    <select
                      id={`automation-condition-operator-${String(index)}`}
                      name={`conditionOperator${String(index)}`}
                      defaultValue="equals"
                    >
                      {OPERATORS.map(([value, labelKey]) => (
                        <option key={value} value={value}>
                          {t(labelKey)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor={`automation-condition-value-${String(index)}`}>
                      {t('automations.value')}
                    </label>
                    <input
                      id={`automation-condition-value-${String(index)}`}
                      name={`conditionValue${String(index)}`}
                    />
                  </div>
                </div>
              ))}
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="automation-wait">{t('automations.waitLabel')}</label>
                  <input
                    id="automation-wait"
                    name="waitMinutes"
                    type="number"
                    min={0}
                    max={43200}
                    defaultValue={0}
                  />
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-action">{t('automations.thenDoThis')}</label>
                  <select id="automation-action" name="actionKey" required>
                    {catalog.actions.map((action) => (
                      <option key={action.key} value={action.key}>
                        {action.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-target">{t('automations.targetLabel')}</label>
                  <select id="automation-target" name="targetField" required>
                    {targetFields.map((field) => (
                      <option key={`${field.value}-${field.label}`} value={field.value}>
                        {field.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="automation-assignee">{t('automations.assigneeLabel')}</label>
                  <input id="automation-assignee" name="assigneeId" />
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-sla-policy">{t('automations.slaLabel')}</label>
                  <input id="automation-sla-policy" name="slaPolicyId" />
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-score">{t('automations.scoreLabel')}</label>
                  <input id="automation-score" name="score" type="number" min={0} max={100} />
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-grade">{t('automations.gradeLabel')}</label>
                  <select id="automation-grade" name="grade" defaultValue="UNKNOWN">
                    {['UNKNOWN', 'COLD', 'WARM', 'HOT'].map((grade) => (
                      <option key={grade} value={grade}>
                        {enumLabel(locale, 'grade', grade)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-lead-status">{t('automations.leadStatusLabel')}</label>
                  <select id="automation-lead-status" name="leadStatus" defaultValue="QUALIFYING">
                    {['QUALIFYING', 'QUALIFIED', 'DISQUALIFIED'].map((status) => (
                      <option key={status} value={status}>
                        {enumLabel(locale, 'leadStatus', status)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="identity-field">
                  <label htmlFor="automation-disqualify">{t('automations.disqualifyLabel')}</label>
                  <input id="automation-disqualify" name="disqualificationReason" />
                </div>
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('automations.saveDraft')}
              </button>
            </form>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('automations.yourEyebrow')}</p>
                <h2>{t('automations.title')}</h2>
              </div>
            </div>
            {dashboard.automations.length ? (
              <div className="identity-role-list" aria-label={t('automations.listLabel')}>
                {dashboard.automations.map((automation) => (
                  <div key={automation.automationId}>
                    <StatusBadge tone={automation.status === 'ENABLED' ? 'success' : 'neutral'}>
                      <bdi>{automation.name}</bdi> ·{' '}
                      {enumLabel(locale, 'automationStatus', automation.status)}
                      {automation.currentVersionNumber
                        ? t('automations.versionSuffix', {
                            version: automation.currentVersionNumber,
                          })
                        : ''}
                      {' · '}
                      <code>{automation.draftTriggerEventType}</code>
                    </StatusBadge>
                    <ApprovalActionForm
                      action={publishAutomation}
                      approvalAction="automation.automation.publish"
                      resourceId={automation.automationId}
                      className="identity-form"
                      submitLabel={t('automations.publish')}
                      finishLabel={t('automations.publishNow')}
                      submitClassName="ds-button ds-button--secondary"
                    >
                      <input type="hidden" name="automationId" value={automation.automationId} />
                    </ApprovalActionForm>
                    {automation.currentVersionNumber ? (
                      <form action={setAutomationEnabled} className="identity-form">
                        <input type="hidden" name="automationId" value={automation.automationId} />
                        <input
                          type="hidden"
                          name="enabled"
                          value={automation.status === 'ENABLED' ? 'false' : 'true'}
                        />
                        <button className="ds-button ds-button--secondary" type="submit">
                          {automation.status === 'ENABLED'
                            ? t('automations.turnOff')
                            : t('automations.turnOn')}
                        </button>
                      </form>
                    ) : null}
                    <TestRunFields
                      t={t}
                      automation={automation}
                      source="draft"
                      triggerEventType={automation.draftTriggerEventType}
                      catalog={catalog}
                      allowSourceChoice={Boolean(
                        automation.currentVersionNumber &&
                          automation.currentVersionTriggerEventType ===
                            automation.draftTriggerEventType,
                      )}
                    />
                    {automation.currentVersionNumber &&
                    automation.currentVersionTriggerEventType &&
                    automation.currentVersionTriggerEventType !==
                      automation.draftTriggerEventType ? (
                      <TestRunFields
                        t={t}
                        automation={automation}
                        source="published"
                        triggerEventType={automation.currentVersionTriggerEventType}
                        catalog={catalog}
                        allowSourceChoice={false}
                      />
                    ) : null}
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('automations.emptyTitle')}
                description={t('automations.emptyDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('automations.runsEyebrow')}</p>
                <h2>{t('automations.recentRuns')}</h2>
              </div>
            </div>
            {dashboard.runs.length ? (
              <div className="identity-role-list" aria-label={t('automations.runsLabel')}>
                {dashboard.runs.map((run) => (
                  <StatusBadge
                    key={run.runId}
                    tone={
                      run.status === 'FAILED'
                        ? 'warning'
                        : run.status === 'COMPLETED'
                          ? 'success'
                          : 'info'
                    }
                  >
                    {t('automations.runLine', {
                      name: run.automationName,
                      version: run.versionNumber,
                      status: enumLabel(locale, 'automationRunStatus', run.status),
                      trigger: run.triggerEventType,
                      when: formatDateTime(locale, run.startedAt),
                    })}
                    {run.lastError ? ` · ${run.lastError}` : ''}
                  </StatusBadge>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('automations.noRunsTitle')}
                description={t('automations.noRunsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
