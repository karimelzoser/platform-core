import type { Metadata } from 'next';
import { identityRequest } from '../identity-api';
import type { Locale } from '../i18n/locale';
import { translate, translatePlural, type MessageKey } from '../i18n/messages';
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
import { saveBusinessProfile, setOnboardingStep } from './actions';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('onboarding.title')} | ${t('shell.brand')}` };
}

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS = new Map<string, MessageKey>(
  Object.entries({
    organization_created: 'onboarding.message.organizationCreated',
    profile_incomplete: 'onboarding.message.profileIncomplete',
    profile_saved: 'onboarding.message.profileSaved',
    invalid_step: 'onboarding.message.invalidStep',
    team_deferred: 'onboarding.message.teamDeferred',
    team_reopened: 'onboarding.message.teamReopened',
    integration_deferred: 'onboarding.message.integrationDeferred',
    integration_reopened: 'onboarding.message.integrationReopened',
    sign_in: 'common.message.signIn',
    not_configured: 'common.message.notConfigured',
    waiting_approval: 'common.message.waitingApproval',
    failed: 'common.message.failed',
  }),
);

type VolumeBand = 'NONE' | '1_100' | '101_1000' | '1001_5000' | '5001_20000' | '20000_PLUS';
type TeamStatus = 'PENDING' | 'INVITED' | 'SKIPPED' | 'COMPLETE';
type IntegrationStatus = 'PENDING' | 'ACTION_REQUIRED' | 'SKIPPED' | 'CONNECTED' | 'DEGRADED';

interface OnboardingState {
  organization: {
    id: string;
    name: string;
    slug: string;
    timezone: string;
    locale: string;
  };
  profile: null | {
    countryCode: string;
    currencyCode: string;
    timezone: string;
    locale: string;
    industryCode: string;
    customerModel: 'B2C' | 'B2B' | 'HYBRID';
    commerceModel:
      | 'ECOMMERCE'
      | 'OMNICHANNEL'
      | 'SERVICES'
      | 'MARKETPLACE'
      | 'WHOLESALE'
      | 'HYBRID'
      | 'OTHER';
    monthlyOrderVolumeBand: VolumeBand;
    monthlyConversationVolumeBand: VolumeBand;
    goals: readonly string[];
    completedAt: string;
    updatedAt: string;
  };
  progress: {
    currentStep: 'BUSINESS_PROFILE' | 'TEAM' | 'INTEGRATION' | 'READY';
    ready: boolean;
    businessProfile: 'PENDING' | 'COMPLETE';
    team: TeamStatus;
    integration: IntegrationStatus;
    activeMemberCount: number;
    pendingInvitationCount: number;
    connectionCount: number;
    connectedConnectionCount: number;
    degradedConnectionCount: number;
    actionRequiredConnectionCount: number;
  };
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

const goals: readonly [string, MessageKey][] = [
  ['SUPPORT_AUTOMATION', 'onboarding.goal.supportAutomation'],
  ['ORDER_OPERATIONS', 'onboarding.goal.orderOperations'],
  ['RECOVERY', 'onboarding.goal.recovery'],
  ['SALES_GROWTH', 'onboarding.goal.salesGrowth'],
  ['CAMPAIGNS', 'onboarding.goal.campaigns'],
  ['SHIPPING', 'onboarding.goal.shipping'],
  ['RETURNS', 'onboarding.goal.returns'],
  ['ANALYTICS', 'onboarding.goal.analytics'],
  ['AI_OPERATORS', 'onboarding.goal.aiOperators'],
];

const volumeBands: readonly [VolumeBand, MessageKey][] = [
  ['NONE', 'onboarding.volume.none'],
  ['1_100', 'onboarding.volume.1_100'],
  ['101_1000', 'onboarding.volume.101_1000'],
  ['1001_5000', 'onboarding.volume.1001_5000'],
  ['5001_20000', 'onboarding.volume.5001_20000'],
  ['20000_PLUS', 'onboarding.volume.20000_PLUS'],
];

export default async function OnboardingPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS.get(message) : undefined;
  const result = await identityRequest<OnboardingState>('/v1/onboarding');

  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('onboarding.unavailableTitle')}
          description={t(
            result.kind === 'authentication_required'
              ? 'common.message.signIn'
              : result.kind === 'configuration_error'
                ? 'common.message.notConfigured'
                : 'common.message.failed',
          )}
          action={
            <a className="ds-button ds-button--secondary" href="/organizations">
              {t('shell.nav.organizations')}
            </a>
          }
        />
      </PageShell>
    );
  }

  const state = result.data;
  const profile = state.profile;
  const currentStep = formatStep(locale, state.progress.currentStep);

  return (
    <PageShell aria-labelledby="onboarding-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('onboarding.eyebrow')}
          title={
            <span id="onboarding-title">
              {t('onboarding.heading', { name: state.organization.name })}
            </span>
          }
          description={t('onboarding.description')}
          actions={
            <>
              <a className="ds-button ds-button--secondary" href="/organizations">
                {t('onboarding.switchOrganization')}
              </a>
              <a className="ds-button ds-button--secondary" href="/settings">
                {t('onboarding.organizationSettings')}
              </a>
            </>
          }
        />

        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid" aria-label={t('onboarding.progressLabel')}>
          <MetricCard
            label={t('onboarding.businessProfile')}
            value={statusLabel(locale, state.progress.businessProfile)}
            detail={
              profile
                ? `${profile.countryCode} · ${profile.currencyCode}`
                : t('onboarding.required')
            }
          />
          <MetricCard
            label={t('onboarding.team')}
            value={statusLabel(locale, state.progress.team)}
            detail={t('onboarding.teamMetricDetail', {
              active: state.progress.activeMemberCount,
              pending: state.progress.pendingInvitationCount,
            })}
          />
          <MetricCard
            label={t('onboarding.integration')}
            value={statusLabel(locale, state.progress.integration)}
            detail={t('onboarding.integrationMetricDetail', {
              connected: state.progress.connectedConnectionCount,
              degraded: state.progress.degradedConnectionCount,
              actionRequired: state.progress.actionRequiredConnectionCount,
            })}
          />
          <MetricCard
            label={t('onboarding.currentStep')}
            value={currentStep}
            detail={state.progress.ready ? t('onboarding.ready') : t('onboarding.resume')}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('onboarding.step1Eyebrow')}</p>
                <h2>{t('onboarding.profileTitle')}</h2>
              </div>
              <StatusBadge
                tone={state.progress.businessProfile === 'COMPLETE' ? 'success' : 'warning'}
              >
                {statusLabel(locale, state.progress.businessProfile)}
              </StatusBadge>
            </div>
            <p className="identity-muted">{t('onboarding.profileNote')}</p>
            <form action={saveBusinessProfile} className="identity-form">
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="onboarding-country">{t('onboarding.countryCode')}</label>
                  <input
                    id="onboarding-country"
                    name="countryCode"
                    required
                    pattern="[A-Za-z]{2}"
                    maxLength={2}
                    defaultValue={profile ? profile.countryCode : 'EG'}
                    autoCapitalize="characters"
                    aria-describedby="onboarding-country-help"
                  />
                  <small id="onboarding-country-help">{t('onboarding.countryHelp')}</small>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-currency">{t('onboarding.currencyCode')}</label>
                  <input
                    id="onboarding-currency"
                    name="currencyCode"
                    required
                    pattern="[A-Za-z]{3}"
                    maxLength={3}
                    defaultValue={profile ? profile.currencyCode : 'EGP'}
                    autoCapitalize="characters"
                    aria-describedby="onboarding-currency-help"
                  />
                  <small id="onboarding-currency-help">{t('onboarding.currencyHelp')}</small>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-locale">{t('onboarding.primaryLanguage')}</label>
                  <select
                    id="onboarding-locale"
                    name="locale"
                    defaultValue={profile ? profile.locale : state.organization.locale}
                  >
                    <option value="en">English</option>
                    <option value="ar">العربية</option>
                  </select>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-timezone">{t('onboarding.timezone')}</label>
                  <input
                    id="onboarding-timezone"
                    name="timezone"
                    required
                    maxLength={100}
                    list="timezone-suggestions"
                    defaultValue={profile ? profile.timezone : state.organization.timezone}
                  />
                  <datalist id="timezone-suggestions">
                    <option value="Africa/Cairo" />
                    <option value="Asia/Riyadh" />
                    <option value="Asia/Dubai" />
                    <option value="Asia/Kuwait" />
                    <option value="Asia/Qatar" />
                    <option value="Asia/Bahrain" />
                    <option value="Asia/Muscat" />
                    <option value="UTC" />
                  </datalist>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-industry">{t('onboarding.industry')}</label>
                  <select
                    id="onboarding-industry"
                    name="industryCode"
                    defaultValue={profile ? profile.industryCode : 'ECOMMERCE'}
                  >
                    <option value="ECOMMERCE">{t('onboarding.industry.ecommerce')}</option>
                    <option value="RETAIL">{t('onboarding.industry.retail')}</option>
                    <option value="SERVICES">{t('onboarding.industry.services')}</option>
                    <option value="REAL_ESTATE">{t('onboarding.industry.realEstate')}</option>
                    <option value="HEALTHCARE">{t('onboarding.industry.healthcare')}</option>
                    <option value="EDUCATION">{t('onboarding.industry.education')}</option>
                    <option value="HOSPITALITY">{t('onboarding.industry.hospitality')}</option>
                    <option value="LOGISTICS">{t('onboarding.industry.logistics')}</option>
                    <option value="MANUFACTURING">{t('onboarding.industry.manufacturing')}</option>
                    <option value="WHOLESALE">{t('onboarding.industry.wholesale')}</option>
                    <option value="OTHER">{t('onboarding.industry.other')}</option>
                  </select>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-customer-model">{t('onboarding.customerModel')}</label>
                  <select
                    id="onboarding-customer-model"
                    name="customerModel"
                    defaultValue={profile ? profile.customerModel : 'B2C'}
                  >
                    <option value="B2C">{t('onboarding.customerModel.b2c')}</option>
                    <option value="B2B">{t('onboarding.customerModel.b2b')}</option>
                    <option value="HYBRID">{t('onboarding.customerModel.hybrid')}</option>
                  </select>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-commerce-model">{t('onboarding.commerceModel')}</label>
                  <select
                    id="onboarding-commerce-model"
                    name="commerceModel"
                    defaultValue={profile ? profile.commerceModel : 'ECOMMERCE'}
                  >
                    <option value="ECOMMERCE">{t('onboarding.industry.ecommerce')}</option>
                    <option value="OMNICHANNEL">{t('onboarding.commerce.omnichannel')}</option>
                    <option value="SERVICES">{t('onboarding.industry.services')}</option>
                    <option value="MARKETPLACE">{t('onboarding.commerce.marketplace')}</option>
                    <option value="WHOLESALE">{t('onboarding.industry.wholesale')}</option>
                    <option value="HYBRID">{t('onboarding.commerce.hybrid')}</option>
                    <option value="OTHER">{t('onboarding.industry.other')}</option>
                  </select>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-order-volume">
                    {t('onboarding.monthlyOrderVolume')}
                  </label>
                  <select
                    id="onboarding-order-volume"
                    name="monthlyOrderVolumeBand"
                    defaultValue={profile ? profile.monthlyOrderVolumeBand : '101_1000'}
                  >
                    {volumeBands.map(([value, label]) => (
                      <option key={value} value={value}>
                        {t(label)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="identity-field">
                  <label htmlFor="onboarding-conversation-volume">
                    {t('onboarding.monthlyConversationVolume')}
                  </label>
                  <select
                    id="onboarding-conversation-volume"
                    name="monthlyConversationVolumeBand"
                    defaultValue={profile ? profile.monthlyConversationVolumeBand : '101_1000'}
                  >
                    {volumeBands.map(([value, label]) => (
                      <option key={value} value={value}>
                        {t(label)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <fieldset className="identity-field">
                <legend>{t('onboarding.primaryGoals')}</legend>
                <div className="identity-role-editor-grid">
                  {goals.map(([value, label], index) => (
                    <label className="identity-role-card" key={value}>
                      <input
                        type="checkbox"
                        name="goals"
                        value={value}
                        defaultChecked={profile ? profile.goals.includes(value) : index === 0}
                      />{' '}
                      <strong>{t(label)}</strong>
                    </label>
                  ))}
                </div>
              </fieldset>

              <button className="ds-button ds-button--primary" type="submit">
                {profile ? t('onboarding.updateProfile') : t('onboarding.saveProfile')}
              </button>
            </form>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('onboarding.step2Eyebrow')}</p>
                <h2>{t('onboarding.teamTitle')}</h2>
              </div>
              <StatusBadge tone={stepTone(state.progress.team)}>
                {statusLabel(locale, state.progress.team)}
              </StatusBadge>
            </div>
            <p className="identity-muted">{teamDescription(locale, state.progress.team)}</p>
            <div className="identity-role-list">
              <StatusBadge tone="info">
                {translatePlural(
                  locale,
                  'onboarding.activeMembers',
                  state.progress.activeMemberCount,
                )}
              </StatusBadge>
              <StatusBadge tone="neutral">
                {translatePlural(
                  locale,
                  'onboarding.pendingInvitations',
                  state.progress.pendingInvitationCount,
                )}
              </StatusBadge>
            </div>
            <div className="identity-section-heading">
              <a className="ds-button ds-button--primary" href="/team">
                {t('onboarding.openTeam')}
              </a>
              {state.progress.team === 'COMPLETE' ? null : (
                <StepDisposition
                  locale={locale}
                  step="TEAM"
                  status={state.progress.team === 'SKIPPED' ? 'PENDING' : 'SKIPPED'}
                />
              )}
            </div>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('onboarding.step3Eyebrow')}</p>
                <h2>{t('onboarding.integrationTitle')}</h2>
              </div>
              <StatusBadge tone={stepTone(state.progress.integration)}>
                {statusLabel(locale, state.progress.integration)}
              </StatusBadge>
            </div>
            <p className="identity-muted">
              {integrationDescription(locale, state.progress.integration)}
            </p>
            <div className="identity-role-list">
              <StatusBadge tone="info">
                {t('onboarding.connectedCount', { count: state.progress.connectedConnectionCount })}
              </StatusBadge>
              <StatusBadge tone="neutral">
                {t('onboarding.degradedCount', { count: state.progress.degradedConnectionCount })}
              </StatusBadge>
              <StatusBadge tone="neutral">
                {t('onboarding.actionRequiredCount', {
                  count: state.progress.actionRequiredConnectionCount,
                })}
              </StatusBadge>
            </div>
            <div className="identity-section-heading">
              <a className="ds-button ds-button--primary" href="/integrations">
                {t('onboarding.openIntegrations')}
              </a>
              {state.progress.integration === 'CONNECTED' ||
              state.progress.integration === 'DEGRADED' ? null : (
                <StepDisposition
                  locale={locale}
                  step="INTEGRATION"
                  status={state.progress.integration === 'SKIPPED' ? 'PENDING' : 'SKIPPED'}
                />
              )}
            </div>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('onboarding.step4Eyebrow')}</p>
                <h2>
                  {state.progress.ready ? t('onboarding.ready') : t('onboarding.finishSetup')}
                </h2>
              </div>
              <StatusBadge tone={state.progress.ready ? 'success' : 'warning'}>
                {state.progress.ready
                  ? t('onboarding.readyBadge')
                  : t('onboarding.inProgressBadge')}
              </StatusBadge>
            </div>
            <p className="identity-muted">
              {state.progress.ready
                ? t('onboarding.readyNote')
                : t('onboarding.resumeStep', {
                    step: formatStep(locale, state.progress.currentStep),
                  })}
            </p>
            <div className="identity-section-heading">
              <a className="ds-button ds-button--primary" href="/customers">
                {t('onboarding.continueWorkspace')}
              </a>
              <a className="ds-button ds-button--secondary" href="/settings">
                {t('onboarding.reviewSettings')}
              </a>
            </div>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function StepDisposition({
  locale,
  step,
  status,
}: {
  locale: Locale;
  step: 'TEAM' | 'INTEGRATION';
  status: 'PENDING' | 'SKIPPED';
}) {
  return (
    <form action={setOnboardingStep}>
      <input type="hidden" name="step" value={step} />
      <input type="hidden" name="status" value={status} />
      <button className="ds-button ds-button--secondary" type="submit">
        {status === 'SKIPPED'
          ? translate(locale, 'onboarding.defer')
          : translate(locale, 'onboarding.reopenStep')}
      </button>
    </form>
  );
}

function stepTone(status: TeamStatus | IntegrationStatus) {
  if (status === 'COMPLETE' || status === 'CONNECTED') return 'success' as const;
  if (status === 'DEGRADED' || status === 'INVITED' || status === 'ACTION_REQUIRED') {
    return 'warning' as const;
  }
  if (status === 'SKIPPED') return 'neutral' as const;
  return 'warning' as const;
}

function statusLabel(
  locale: Locale,
  status: TeamStatus | IntegrationStatus | 'PENDING' | 'COMPLETE',
): string {
  const keys = new Map<string, MessageKey>(
    Object.entries({
      PENDING: 'onboarding.status.pending',
      INVITED: 'onboarding.status.invited',
      SKIPPED: 'onboarding.status.skipped',
      COMPLETE: 'onboarding.status.complete',
      ACTION_REQUIRED: 'onboarding.status.actionRequired',
      CONNECTED: 'onboarding.status.connected',
      DEGRADED: 'onboarding.status.degraded',
    }),
  );
  const key = keys.get(status);
  return key ? translate(locale, key) : translate(locale, 'onboarding.status.pending');
}

function formatStep(locale: Locale, step: OnboardingState['progress']['currentStep']): string {
  if (step === 'BUSINESS_PROFILE') return translate(locale, 'onboarding.step.businessProfile');
  if (step === 'TEAM') return translate(locale, 'onboarding.step.team');
  if (step === 'INTEGRATION') return translate(locale, 'onboarding.step.integration');
  return translate(locale, 'onboarding.step.ready');
}

function teamDescription(locale: Locale, status: TeamStatus): string {
  if (status === 'COMPLETE') return translate(locale, 'onboarding.teamNote.complete');
  if (status === 'INVITED') return translate(locale, 'onboarding.teamNote.invited');
  if (status === 'SKIPPED') return translate(locale, 'onboarding.teamNote.skipped');
  return translate(locale, 'onboarding.teamNote.pending');
}

function integrationDescription(locale: Locale, status: IntegrationStatus): string {
  if (status === 'CONNECTED') return translate(locale, 'onboarding.integrationNote.connected');
  if (status === 'DEGRADED') return translate(locale, 'onboarding.integrationNote.degraded');
  if (status === 'ACTION_REQUIRED')
    return translate(locale, 'onboarding.integrationNote.actionRequired');
  if (status === 'SKIPPED') return translate(locale, 'onboarding.integrationNote.skipped');
  return translate(locale, 'onboarding.integrationNote.pending');
}
