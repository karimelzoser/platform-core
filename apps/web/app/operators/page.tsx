import type { Metadata } from 'next';
import { platformRequest } from '../campaigns/platform-api';
import { enumLabel } from '../i18n/enums';
import { formatMoneyMinor, formatNumber } from '../i18n/locale';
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
  resumeOperatorRun,
  runOperator,
  runOperatorEvals,
  setOperatorKillSwitch,
  setOperatorMode,
  setTenantKillSwitch,
} from './actions';
import {
  OPERATOR_MODES,
  gatewayLabel,
  modeDescription,
  modeLabel,
  runStatusLabel,
  runStatusTone,
} from './operators-format';

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  mode_changed: 'operators.message.modeChanged',
  kill_switch_on: 'operators.message.killSwitchOn',
  kill_switch_off: 'operators.message.killSwitchOff',
  all_stopped: 'operators.message.allStopped',
  tenant_kill_switch_off: 'operators.message.tenantKillSwitchOff',
  run_recorded: 'operators.message.runRecorded',
  evals_recorded: 'operators.message.evalsRecorded',
  run_updated: 'operators.message.runUpdated',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('operators.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Operator {
  id: string;
  name: string;
  plainSummary: string;
  mode: string;
  effectiveMode: string;
  killSwitch: boolean;
  knowledgeScope: string;
  caps: { dailyRunCap: number; hourlyRunCap: number; dailyCostCapMinor: number; currency: string };
  tools: readonly { toolId: string; risk: string; granted: boolean }[];
  channelEligible: boolean;
  channelTriggerEnabled: boolean;
  eval: {
    latest: { passed: number; total: number; gatePassed: boolean; providerFake: boolean } | null;
    autoAllowed: boolean;
  };
}

interface OperatorsResponse {
  tenantKillSwitch: boolean;
  gatewayConfigured: boolean;
  gatewayFake: boolean;
  operators: readonly Operator[];
}

interface RunOutcome {
  runId: string;
  operatorId: string;
  mode: string;
  status: string;
  summary: string;
  answer: string | null;
  providerFake: boolean;
  handoverReason: string | null;
  approvalId: string | null;
  confidence: number | null;
  proposals: readonly {
    toolId: string;
    risk: string;
    decision: string;
    reason: string;
  }[];
  citations: readonly { documentTitle: string; documentVersion: number }[];
  plainTrace: readonly string[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function OperatorsPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [operatorsResult, runsResult] = await Promise.all([
    platformRequest<OperatorsResponse>('/v1/ai/operators'),
    platformRequest<{ runs: readonly RunOutcome[] }>('/v1/ai/operators/runs?limit=20'),
  ]);
  if (operatorsResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('operators.unavailableTitle')}
          description={t('operators.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const { operators, tenantKillSwitch, gatewayConfigured, gatewayFake } = operatorsResult.data;
  const runs = runsResult.kind === 'success' ? runsResult.data.runs : [];
  const activeCount = operators.filter((operator) => operator.effectiveMode !== 'OFF').length;

  return (
    <PageShell aria-labelledby="operators-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('operators.eyebrow')}
          title={<span id="operators-title">{t('operators.title')}</span>}
          description={t('operators.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard label={t('operators.metric.operators')} value={operators.length} />
          <MetricCard label={t('operators.metric.switchedOn')} value={activeCount} />
          <MetricCard
            label={t('operators.metric.model')}
            value={
              gatewayFake
                ? t('operators.model.test')
                : gatewayConfigured
                  ? t('operators.model.connected')
                  : t('operators.model.notSetUp')
            }
            detail={gatewayLabel(locale, { configured: gatewayConfigured, fake: gatewayFake })}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('operators.safetyEyebrow')}</p>
                <h2>{t('operators.stopEverything')}</h2>
              </div>
              <StatusBadge tone={tenantKillSwitch ? 'danger' : 'neutral'}>
                {tenantKillSwitch ? t('operators.allStopped') : t('operators.killSwitchOff')}
              </StatusBadge>
            </div>
            <p className="identity-muted">{t('operators.killSwitchNote')}</p>
            <form action={setTenantKillSwitch} className="identity-form">
              <input type="hidden" name="on" value={tenantKillSwitch ? 'false' : 'true'} />
              <button
                className={`ds-button ${tenantKillSwitch ? 'ds-button--secondary' : 'ds-button--primary'}`}
                type="submit"
              >
                {tenantKillSwitch ? t('operators.turnKillSwitchOff') : t('operators.stopAllNow')}
              </button>
            </form>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('operators.tryEyebrow')}</p>
                <h2>{t('operators.runOperator')}</h2>
              </div>
              <StatusBadge tone="info">{t('operators.recordedInHistory')}</StatusBadge>
            </div>
            <form action={runOperator} className="identity-form">
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="operator-run-id">{t('operators.operator')}</label>
                  <select id="operator-run-id" name="operatorId" required>
                    {operators.map((operator) => (
                      <option key={operator.id} value={operator.id}>
                        {operator.name} ({modeLabel(locale, operator.effectiveMode)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="identity-field">
                <label htmlFor="operator-run-text">{t('operators.customerMessage')}</label>
                <textarea
                  id="operator-run-text"
                  name="text"
                  rows={3}
                  required
                  maxLength={8000}
                  placeholder={t('operators.customerMessagePlaceholder')}
                />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('operators.run')}
              </button>
            </form>
          </Stack>
        </SurfaceCard>

        <Stack>
          {operators.map((operator) => (
            <SurfaceCard key={operator.id}>
              <Stack gap="compact">
                <div className="identity-section-heading">
                  <div>
                    <h2>
                      <bdi>{operator.name}</bdi>
                    </h2>
                    <p className="identity-muted">{operator.plainSummary}</p>
                  </div>
                  <StatusBadge tone={operator.effectiveMode === 'OFF' ? 'neutral' : 'success'}>
                    {operator.killSwitch
                      ? t('operators.stoppedKillSwitch')
                      : modeLabel(locale, operator.mode)}
                  </StatusBadge>
                </div>
                <p className="identity-muted">
                  {modeDescription(locale, operator.mode)}{' '}
                  {operator.knowledgeScope === 'none'
                    ? t('operators.knowledgeNone')
                    : operator.knowledgeScope === 'members'
                      ? t('operators.knowledgeAll')
                      : t('operators.knowledgeScope', { scope: operator.knowledgeScope })}{' '}
                  {t('operators.limits', {
                    daily: formatNumber(locale, operator.caps.dailyRunCap),
                    hourly: formatNumber(locale, operator.caps.hourlyRunCap),
                    cost: formatMoneyMinor(
                      locale,
                      operator.caps.dailyCostCapMinor,
                      operator.caps.currency,
                    ),
                  })}
                </p>
                <p className="identity-muted">
                  {t('operators.allowedActions', {
                    actions: operator.tools.length
                      ? operator.tools
                          .map((tool) =>
                            t(tool.granted ? 'operators.toolGranted' : 'operators.toolNotGranted', {
                              tool: tool.toolId,
                              risk: enumLabel(locale, 'risk', tool.risk.toUpperCase()),
                            }),
                          )
                          .join(' · ')
                      : t('operators.noActions'),
                  })}
                </p>
                <p className="identity-muted">
                  {operator.channelTriggerEnabled
                    ? t('operators.channelOn')
                    : t('operators.channelOff')}{' '}
                  {operator.eval.latest
                    ? t('operators.evalResult', {
                        passed: formatNumber(locale, operator.eval.latest.passed),
                        total: formatNumber(locale, operator.eval.latest.total),
                        gate: t(
                          operator.eval.autoAllowed
                            ? 'operators.evalGatePassed'
                            : 'operators.evalGateBlocked',
                        ),
                      })
                    : t('operators.evalNone')}
                </p>
                <div className="identity-form-grid">
                  <form action={setOperatorMode} className="identity-form">
                    <input type="hidden" name="operatorId" value={operator.id} />
                    <div className="identity-field">
                      <label htmlFor={`operator-mode-${operator.id}`}>{t('operators.mode')}</label>
                      <select
                        id={`operator-mode-${operator.id}`}
                        name="mode"
                        defaultValue={operator.mode}
                      >
                        {OPERATOR_MODES.map((value) => (
                          <option key={value} value={value}>
                            {modeLabel(locale, value)}
                          </option>
                        ))}
                      </select>
                    </div>
                    {operator.channelEligible ? (
                      <div className="identity-field">
                        <label htmlFor={`operator-channel-${operator.id}`}>
                          {t('operators.channelTrigger')}
                        </label>
                        <input
                          id={`operator-channel-${operator.id}`}
                          name="channelTriggerEnabled"
                          type="checkbox"
                          value="true"
                          defaultChecked={operator.channelTriggerEnabled}
                        />
                      </div>
                    ) : null}
                    <button className="ds-button ds-button--secondary" type="submit">
                      {t('operators.changeMode')}
                    </button>
                  </form>
                  <form action={runOperatorEvals} className="identity-form">
                    <input type="hidden" name="operatorId" value={operator.id} />
                    <button className="ds-button ds-button--secondary" type="submit">
                      {t('operators.runEvals')}
                    </button>
                  </form>
                  <form action={setOperatorKillSwitch} className="identity-form">
                    <input type="hidden" name="operatorId" value={operator.id} />
                    <input type="hidden" name="on" value={operator.killSwitch ? 'false' : 'true'} />
                    <button className="ds-button ds-button--secondary" type="submit">
                      {operator.killSwitch
                        ? t('operators.turnKillSwitchOff')
                        : t('operators.stopThisNow')}
                    </button>
                  </form>
                </div>
              </Stack>
            </SurfaceCard>
          ))}
        </Stack>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('operators.historyEyebrow')}</p>
                <h2>{t('operators.recentRuns')}</h2>
              </div>
            </div>
            {runs.length ? (
              <Stack gap="compact">
                {runs.map((run) => (
                  <article key={run.runId} className="identity-notice">
                    <p>
                      <strong>
                        <bdi>{run.operatorId}</bdi>
                      </strong>{' '}
                      <StatusBadge tone={runStatusTone(run.status)}>
                        {runStatusLabel(locale, run.status)}
                      </StatusBadge>{' '}
                      <span className="identity-muted">
                        {modeLabel(locale, run.mode)}
                        {run.providerFake ? t('operators.testProviderSuffix') : ''}
                        {run.confidence !== null
                          ? ` · ${t('operators.confidence', { value: formatNumber(locale, run.confidence) })}`
                          : ''}
                        {run.handoverReason ? (
                          <>
                            {' '}
                            · <code>{run.handoverReason}</code>
                          </>
                        ) : (
                          ''
                        )}
                      </span>
                    </p>
                    <p>{run.summary}</p>
                    {run.answer ? <p className="identity-muted">{run.answer}</p> : null}
                    {run.citations.length ? (
                      <p className="identity-muted">
                        {t('operators.sources', {
                          sources: run.citations
                            .map((citation) =>
                              t('operators.sourceVersion', {
                                title: citation.documentTitle,
                                version: formatNumber(locale, citation.documentVersion),
                              }),
                            )
                            .join(' · '),
                        })}
                      </p>
                    ) : null}
                    <ul className="identity-muted">
                      {run.plainTrace.map((line, index) => (
                        <li key={`${run.runId}-${String(index)}`}>{line}</li>
                      ))}
                    </ul>
                    {run.status === 'awaiting_approval' ? (
                      <form action={resumeOperatorRun} className="identity-form">
                        <input type="hidden" name="runId" value={run.runId} />
                        <div className="identity-field">
                          <label htmlFor={`operator-resume-${run.runId}`}>
                            {t('operators.approvalIdLabel')}
                          </label>
                          <input
                            id={`operator-resume-${run.runId}`}
                            name="approvalId"
                            defaultValue={run.approvalId ?? ''}
                            placeholder={t('operators.approvalIdPlaceholder')}
                          />
                        </div>
                        <button className="ds-button ds-button--primary" type="submit">
                          {t('operators.approveAndRun')}
                        </button>
                      </form>
                    ) : null}
                  </article>
                ))}
              </Stack>
            ) : (
              <EmptyState
                title={t('operators.noRunsTitle')}
                description={t('operators.noRunsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
