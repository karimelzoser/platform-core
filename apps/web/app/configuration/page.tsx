import type { Metadata } from 'next';
import { ApprovalActionForm } from '../approval-action-form';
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
  applySetupVersion,
  createSetupVersion,
  createSetupVersionFromBlueprint,
  rollbackSetupVersion,
  saveBlueprint,
} from './actions';
import { platformRequest, type PlatformApiResult } from './platform-api';
import { ConfigurationFormWithPreview, ConfigurationPreviewForm } from './preview-form';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, formatNumber, type Locale } from '../i18n/locale';
import type { MessageKey, MessageParams } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

type T = (key: MessageKey, params?: MessageParams) => string;

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  version_saved: 'configuration.message.versionSaved',
  version_saved_problems: 'configuration.message.versionSavedProblems',
  version_from_blueprint: 'configuration.message.versionFromBlueprint',
  blueprint_saved: 'configuration.message.blueprintSaved',
  blueprint_saved_problems: 'configuration.message.blueprintSavedProblems',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('configuration.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Bundle {
  bundleId: string;
  name: string;
  version: number;
  status: string;
  validation: { errors: string[]; warnings: string[] };
  appliedAt: string | null;
  createdAt: string;
}

interface Blueprint {
  blueprintId: string;
  name: string;
  description: string | null;
  version: number;
  status: string;
  validation: { errors: string[]; warnings: string[] };
}

interface BusinessProfile {
  countryCode: string;
  currencyCode: string;
  timezone: string;
  locale: string;
  industryCode: string;
  customerModel: string;
  commerceModel: string;
  monthlyOrderVolumeBand: string;
  monthlyConversationVolumeBand: string;
  goals: string[];
}

interface SetupList {
  blueprints: Blueprint[];
  bundles: Bundle[];
  current: {
    businessProfile: BusinessProfile | null;
    organizationProfile: { name: string; locale: string; timezone: string };
    automations: readonly { automationId: string; name: string; status: string }[];
  };
}

interface BundleDetail {
  bundle: Bundle;
  diff: readonly { label: string; change: string; lines: string[] }[];
  attempts: readonly {
    attemptId: string;
    outcome: string;
    steps: readonly { action: string; outcome: string; detail?: string }[];
    createdAt: string;
  }[];
  rollbackNotes: string[];
}

interface PageProps {
  searchParams: Promise<{ message?: string; bundle?: string }>;
}

const GOALS = [
  'SUPPORT_AUTOMATION',
  'ORDER_OPERATIONS',
  'RECOVERY',
  'SALES_GROWTH',
  'CAMPAIGNS',
  'SHIPPING',
  'RETURNS',
  'ANALYTICS',
  'AI_OPERATORS',
] as const;

const BANDS = ['NONE', '1_100', '101_1000', '1001_5000', '5001_20000', '20000_PLUS'] as const;

/* Raw API detail is never echoed; validation/diff/rollback text is API
 * data shown as returned (see docs/UX_I18N.md). */
function failureMessage(result: PlatformApiResult<unknown>, t: T): string {
  if (result.kind === 'authentication_required') return t('common.message.signIn');
  if (result.kind === 'configuration_error') return t('common.message.notConfigured');
  return t('common.message.failed');
}

export default async function ConfigurationPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message, bundle: selectedId } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const listResult = await platformRequest<SetupList>('/v1/configuration');
  if (listResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('configuration.unavailableTitle')}
          description={failureMessage(listResult, t)}
        />
      </PageShell>
    );
  }
  const { blueprints, bundles, current } = listResult.data;
  const inForce = bundles.find((bundle) => bundle.status === 'APPLIED');
  const detailResult = selectedId
    ? await platformRequest<BundleDetail>(`/v1/configuration/bundles/${selectedId}`)
    : null;
  const detail = detailResult?.kind === 'success' ? detailResult.data : null;
  const business = current.businessProfile;

  return (
    <PageShell aria-labelledby="configuration-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('configuration.eyebrow')}
          title={<span id="configuration-title">{t('configuration.title')}</span>}
          description={t('configuration.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard
            label={t('configuration.title')}
            value={formatNumber(locale, bundles.length)}
          />
          <MetricCard
            label={t('configuration.metricInForce')}
            value={
              inForce
                ? t('configuration.versionValue', { version: inForce.version })
                : t('configuration.noneYet')
            }
          />
          <MetricCard
            label={t('configuration.blueprints')}
            value={formatNumber(locale, blueprints.length)}
          />
        </div>

        {detail ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">
                    {t('configuration.versionEyebrow', { version: detail.bundle.version })}
                  </p>
                  <h2>
                    <bdi>{detail.bundle.name}</bdi>
                  </h2>
                </div>
                <StatusBadge tone={detail.bundle.status === 'APPLIED' ? 'success' : 'neutral'}>
                  {enumLabel(locale, 'setupStatus', detail.bundle.status)}
                </StatusBadge>
              </div>
              {detail.bundle.validation.errors.length > 0 ? (
                <div className="form-error" role="alert">
                  {detail.bundle.validation.errors.map((error) => (
                    <p key={error}>{error}</p>
                  ))}
                </div>
              ) : null}
              {detail.bundle.validation.warnings.map((warning) => (
                <p className="identity-muted" key={warning}>
                  {warning}
                </p>
              ))}
              <h3>{t('configuration.whatWouldChange')}</h3>
              {detail.diff.map((entry) => (
                <div key={entry.label}>
                  <p>
                    <strong>{entry.label}</strong>
                  </p>
                  <ul>
                    {entry.lines.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              ))}
              {detail.rollbackNotes.map((note) => (
                <p className="identity-muted" key={note}>
                  {note}
                </p>
              ))}
              <ConfigurationPreviewForm bundleId={detail.bundle.bundleId} />
              {detail.bundle.status === 'VALIDATED' || detail.bundle.status === 'FAILED' ? (
                <ApprovalActionForm
                  action={applySetupVersion}
                  approvalAction="configuration.bundle.apply"
                  resourceId={detail.bundle.bundleId}
                  className="identity-form"
                  submitLabel={t('configuration.applyThis')}
                  finishLabel={t('configuration.applyNow')}
                >
                  <input type="hidden" name="bundleId" value={detail.bundle.bundleId} />
                </ApprovalActionForm>
              ) : null}
              {detail.bundle.status === 'SUPERSEDED' ? (
                <ApprovalActionForm
                  action={rollbackSetupVersion}
                  approvalAction="configuration.bundle.apply"
                  resourceId={detail.bundle.bundleId}
                  className="identity-form"
                  submitLabel={t('configuration.rollbackThis')}
                  finishLabel={t('configuration.rollbackNow')}
                >
                  <input type="hidden" name="bundleId" value={detail.bundle.bundleId} />
                </ApprovalActionForm>
              ) : null}
              {detail.attempts.length > 0 ? (
                <>
                  <h3>{t('configuration.applyHistory')}</h3>
                  {detail.attempts.map((attempt) => (
                    <p className="identity-muted" key={attempt.attemptId}>
                      {t('configuration.attemptLine', {
                        when: formatDateTime(locale, attempt.createdAt),
                        outcome: t(
                          attempt.outcome === 'APPLIED'
                            ? 'configuration.attemptApplied'
                            : 'configuration.attemptStopped',
                        ),
                        steps: attempt.steps
                          .map((step) => `${step.action}: ${step.outcome.replaceAll('_', ' ')}`)
                          .join('; '),
                      })}
                    </p>
                  ))}
                </>
              ) : null}
            </Stack>
          </SurfaceCard>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('configuration.historyEyebrow')}</p>
                <h2>{t('configuration.versions')}</h2>
              </div>
            </div>
            {bundles.length ? (
              <div className="identity-role-list" aria-label={t('configuration.title')}>
                {bundles.map((bundle) => (
                  <p key={bundle.bundleId}>
                    <StatusBadge tone={bundle.status === 'APPLIED' ? 'success' : 'neutral'}>
                      {t('configuration.versionLine', {
                        version: bundle.version,
                        name: bundle.name,
                        status: enumLabel(locale, 'setupStatus', bundle.status),
                      })}
                    </StatusBadge>{' '}
                    <a href={`/configuration?bundle=${bundle.bundleId}`}>
                      {t('configuration.reviewChanges')}
                    </a>
                  </p>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('configuration.emptyTitle')}
                description={t('configuration.emptyDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('configuration.newEyebrow')}</p>
                <h2>{t('configuration.saveTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('configuration.applyNeedsApproval')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('configuration.saveHelp')}</p>
            <ConfigurationFormWithPreview
              saveAction={createSetupVersion}
              saveLabel={t('configuration.saveVersion')}
            >
              <SetupFields
                current={current}
                business={business}
                idPrefix="version"
                locale={locale}
                t={t}
              />
            </ConfigurationFormWithPreview>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('configuration.blueprintsEyebrow')}</p>
                <h2>{t('configuration.blueprintsTitle')}</h2>
              </div>
            </div>
            {blueprints.length ? (
              <div className="identity-role-list" aria-label={t('configuration.blueprints')}>
                {blueprints.map((blueprint) => (
                  <div key={blueprint.blueprintId}>
                    <form action={createSetupVersionFromBlueprint} className="identity-form">
                      <StatusBadge tone="neutral">
                        {t('configuration.blueprintLine', {
                          name: blueprint.name,
                          version: blueprint.version,
                          status: enumLabel(locale, 'setupStatus', blueprint.status),
                        })}
                      </StatusBadge>
                      <input type="hidden" name="blueprintId" value={blueprint.blueprintId} />
                      <div className="identity-field">
                        <label htmlFor={`blueprint-name-${blueprint.blueprintId}`}>
                          {t('configuration.newVersionName')}
                        </label>
                        <input
                          id={`blueprint-name-${blueprint.blueprintId}`}
                          name="name"
                          required
                          maxLength={240}
                          defaultValue={t('configuration.fromBlueprint', {
                            name: blueprint.name,
                          })}
                        />
                      </div>
                      <button className="ds-button ds-button--secondary" type="submit">
                        {t('configuration.startFromBlueprint')}
                      </button>
                    </form>
                    <ConfigurationPreviewForm
                      blueprintId={blueprint.blueprintId}
                      label={t('configuration.previewBlueprint')}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('configuration.noBlueprintsTitle')}
                description={t('configuration.noBlueprintsDescription')}
              />
            )}
            <ConfigurationFormWithPreview
              saveAction={saveBlueprint}
              saveLabel={t('configuration.saveAsBlueprint')}
              saveClassName="ds-button ds-button--secondary"
            >
              <SetupFields
                current={current}
                business={business}
                idPrefix="blueprint"
                locale={locale}
                t={t}
              />
            </ConfigurationFormWithPreview>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function SetupFields({
  current,
  business,
  idPrefix,
  locale,
  t,
}: {
  current: SetupList['current'];
  business: BusinessProfile | null;
  idPrefix: string;
  locale: Locale;
  t: T;
}) {
  const organization = current.organizationProfile;
  return (
    <>
      <div className="identity-field">
        <label htmlFor={`${idPrefix}-setup-name`}>{t('configuration.name')}</label>
        <input id={`${idPrefix}-setup-name`} name="name" required maxLength={240} />
      </div>
      <fieldset className="identity-radio-group">
        <legend>
          <label>
            <input type="checkbox" name="includeOrganization" defaultChecked />{' '}
            {t('configuration.organizationProfile')}
          </label>
        </legend>
        <div className="identity-form-grid">
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-org-name`}>
              {t('configuration.organizationName')}
            </label>
            <input
              id={`${idPrefix}-setup-org-name`}
              name="organizationName"
              required
              maxLength={200}
              defaultValue={organization.name}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-org-timezone`}>{t('configuration.timezone')}</label>
            <input
              id={`${idPrefix}-setup-org-timezone`}
              name="organizationTimezone"
              required
              defaultValue={organization.timezone}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-org-locale`}>{t('common.language')}</label>
            <input
              id={`${idPrefix}-setup-org-locale`}
              name="organizationLocale"
              required
              defaultValue={organization.locale}
            />
          </div>
        </div>
      </fieldset>
      <fieldset className="identity-radio-group">
        <legend>
          <label>
            <input type="checkbox" name="includeBusiness" defaultChecked={Boolean(business)} />{' '}
            {t('configuration.businessProfile')}
          </label>
        </legend>
        <div className="identity-form-grid">
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-country`}>{t('configuration.countryCode')}</label>
            <input
              id={`${idPrefix}-setup-country`}
              name="countryCode"
              maxLength={2}
              defaultValue={business?.countryCode ?? ''}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-currency`}>{t('configuration.currencyCode')}</label>
            <input
              id={`${idPrefix}-setup-currency`}
              name="currencyCode"
              maxLength={3}
              defaultValue={business?.currencyCode ?? ''}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-industry`}>{t('configuration.industryCode')}</label>
            <input
              id={`${idPrefix}-setup-industry`}
              name="industryCode"
              defaultValue={business?.industryCode ?? ''}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-business-timezone`}>
              {t('configuration.timezone')}
            </label>
            <input
              id={`${idPrefix}-setup-business-timezone`}
              name="businessTimezone"
              defaultValue={business?.timezone ?? organization.timezone}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-business-locale`}>{t('common.language')}</label>
            <input
              id={`${idPrefix}-setup-business-locale`}
              name="businessLocale"
              defaultValue={business?.locale ?? organization.locale}
            />
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-customer-model`}>
              {t('configuration.customers')}
            </label>
            <select
              id={`${idPrefix}-setup-customer-model`}
              name="customerModel"
              defaultValue={business?.customerModel ?? 'B2C'}
            >
              {['B2C', 'B2B', 'HYBRID'].map((value) => (
                <option key={value} value={value}>
                  {enumLabel(locale, 'customerModel', value)}
                </option>
              ))}
            </select>
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-commerce-model`}>
              {t('configuration.commerceModel')}
            </label>
            <select
              id={`${idPrefix}-setup-commerce-model`}
              name="commerceModel"
              defaultValue={business?.commerceModel ?? 'ECOMMERCE'}
            >
              {[
                'ECOMMERCE',
                'OMNICHANNEL',
                'SERVICES',
                'MARKETPLACE',
                'WHOLESALE',
                'HYBRID',
                'OTHER',
              ].map((value) => (
                <option key={value} value={value}>
                  {enumLabel(locale, 'commerceModel', value)}
                </option>
              ))}
            </select>
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-order-band`}>
              {t('configuration.ordersPerMonth')}
            </label>
            <select
              id={`${idPrefix}-setup-order-band`}
              name="monthlyOrderVolumeBand"
              defaultValue={business?.monthlyOrderVolumeBand ?? '101_1000'}
            >
              {BANDS.map((value) => (
                <option key={value} value={value}>
                  {value === 'NONE' ? t('enum.volumeBand.none') : value.replace('_', '–')}
                </option>
              ))}
            </select>
          </div>
          <div className="identity-field">
            <label htmlFor={`${idPrefix}-setup-conversation-band`}>
              {t('configuration.conversationsPerMonth')}
            </label>
            <select
              id={`${idPrefix}-setup-conversation-band`}
              name="monthlyConversationVolumeBand"
              defaultValue={business?.monthlyConversationVolumeBand ?? '101_1000'}
            >
              {BANDS.map((value) => (
                <option key={value} value={value}>
                  {value === 'NONE' ? t('enum.volumeBand.none') : value.replace('_', '–')}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="identity-field">
          <span>{t('configuration.goals')}</span>
          {GOALS.map((value) => (
            <label key={value}>
              <input
                type="checkbox"
                name="goals"
                value={value}
                defaultChecked={business?.goals.includes(value) ?? false}
              />{' '}
              {enumLabel(locale, 'goal', value)}
            </label>
          ))}
        </div>
      </fieldset>
      {current.automations.length > 0 ? (
        <fieldset className="identity-radio-group">
          <legend>{t('configuration.automationDraftsLegend')}</legend>
          {current.automations.map((automation) => (
            <label key={automation.automationId}>
              <input type="checkbox" name="automationIds" value={automation.automationId} />{' '}
              {automation.name}
            </label>
          ))}
        </fieldset>
      ) : null}
    </>
  );
}
