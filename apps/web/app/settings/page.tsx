import type { Metadata } from 'next';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { ApprovalActionForm } from '../approval-action-form';
import { identityRequest } from '../identity-api';
import { enumLabel } from '../i18n/enums';
import type { Locale } from '../i18n/locale';
import { translate, type MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { updateMfaPolicy, updateOrganization, updateProfile } from './actions';

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  profile_updated: 'settings.message.profileUpdated',
  organization_updated: 'settings.message.organizationUpdated',
  locale_timezone_required: 'settings.message.localeTimezoneRequired',
  organization_required: 'settings.message.organizationRequired',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('settings.title')} | ${t('shell.brand')}` };
}

interface ProfileView {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  locale: string;
  timezone: string;
  updatedAt: string;
}

interface OrganizationView {
  id: string;
  name: string;
  slug: string;
  status: string;
  timezone: string;
  locale: string;
  mfaPolicy: 'OPTIONAL' | 'REQUIRED_FOR_PRIVILEGED' | 'REQUIRED_FOR_ALL';
  profileOwnerMembershipId: string | null;
  updatedAt: string;
}

interface SessionView {
  membershipId: string;
  tenantId: string;
  tenantName: string;
  roleCodes: readonly string[];
  mfaPolicy: string;
  mfaSatisfied: boolean;
}

interface MemberList {
  items: readonly {
    membershipId: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    status: string;
  }[];
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function SettingsPage({ searchParams }: PageProps) {
  const { message } = await searchParams;
  const { locale, t } = await getTranslations();
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [profile, organization, session, members] = await Promise.all([
    identityRequest<ProfileView>('/v1/identity/profile'),
    identityRequest<OrganizationView>('/v1/identity/organization'),
    identityRequest<SessionView>('/v1/session'),
    identityRequest<MemberList>('/v1/identity/members'),
  ]);

  const failure = firstFailure(locale, profile, organization, session, members);
  if (failure) {
    return (
      <PageShell>
        <EmptyState
          title={t('settings.unavailableTitle')}
          description={failure}
          action={
            <a className="ds-button ds-button--secondary" href="/organizations">
              {t('settings.organizations')}
            </a>
          }
        />
      </PageShell>
    );
  }
  if (
    profile.kind !== 'success' ||
    organization.kind !== 'success' ||
    session.kind !== 'success' ||
    members.kind !== 'success'
  ) {
    return null;
  }

  return (
    <PageShell aria-labelledby="settings-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('settings.eyebrow')}
          title={<span id="settings-title">{t('settings.title')}</span>}
          description={t('settings.description')}
          actions={
            <>
              <a className="ds-button ds-button--secondary" href="/team">
                {t('settings.teamAndRoles')}
              </a>
              <a className="ds-button ds-button--secondary" href="/organizations">
                {t('settings.switchOrganization')}
              </a>
            </>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="identity-settings-grid">
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{t('settings.profileEyebrow')}</p>
                  <h2>{t('settings.yourPreferences')}</h2>
                </div>
                <StatusBadge tone="success">{t('settings.selfService')}</StatusBadge>
              </div>
              <p className="identity-muted">{t('settings.profileNote')}</p>
              <form action={updateProfile} className="identity-form">
                <div className="identity-form-grid">
                  <div className="identity-field">
                    <label htmlFor="profile-first-name">{t('settings.firstName')}</label>
                    <input
                      id="profile-first-name"
                      name="firstName"
                      defaultValue={profile.data.firstName ?? ''}
                      autoComplete="given-name"
                    />
                  </div>
                  <div className="identity-field">
                    <label htmlFor="profile-last-name">{t('settings.lastName')}</label>
                    <input
                      id="profile-last-name"
                      name="lastName"
                      defaultValue={profile.data.lastName ?? ''}
                      autoComplete="family-name"
                    />
                  </div>
                </div>
                <div className="identity-readonly-field">
                  <span>{t('common.email')}</span>
                  <strong>
                    {profile.data.email ? (
                      <bdi>{profile.data.email}</bdi>
                    ) : (
                      t('settings.emailManaged')
                    )}
                  </strong>
                </div>
                <LocaleTimezoneFields
                  prefix="profile"
                  uiLocale={locale}
                  locale={profile.data.locale}
                  timezone={profile.data.timezone}
                />
                <button className="ds-button ds-button--primary" type="submit">
                  {t('settings.saveProfile')}
                </button>
              </form>
            </Stack>
          </SurfaceCard>

          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{t('settings.organizationEyebrow')}</p>
                  <h2>{t('settings.workspaceDefaults')}</h2>
                </div>
                <StatusBadge tone="info">
                  {enumLabel(locale, 'organizationStatus', organization.data.status)}
                </StatusBadge>
              </div>
              <form action={updateOrganization} className="identity-form">
                <div className="identity-field">
                  <label htmlFor="organization-settings-name">
                    {t('settings.organizationName')}
                  </label>
                  <input
                    id="organization-settings-name"
                    name="name"
                    required
                    maxLength={200}
                    defaultValue={organization.data.name}
                  />
                </div>
                <div className="identity-readonly-field">
                  <span>{t('settings.workspaceSlug')}</span>
                  <strong>
                    <bdi>{organization.data.slug}</bdi>
                  </strong>
                </div>
                <LocaleTimezoneFields
                  prefix="organization"
                  uiLocale={locale}
                  locale={organization.data.locale}
                  timezone={organization.data.timezone}
                />
                <div className="identity-field">
                  <label htmlFor="profile-owner-membership">{t('settings.primaryOwner')}</label>
                  <select
                    id="profile-owner-membership"
                    name="profileOwnerMembershipId"
                    defaultValue={organization.data.profileOwnerMembershipId ?? ''}
                  >
                    <option value="">{t('settings.noPrimaryOwner')}</option>
                    {members.data.items
                      .filter((member) => member.status === 'ACTIVE')
                      .map((member) => (
                        <option key={member.membershipId} value={member.membershipId}>
                          {memberName(locale, member)}
                        </option>
                      ))}
                  </select>
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('settings.saveOrganization')}
                </button>
              </form>
            </Stack>
          </SurfaceCard>
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('settings.authEyebrow')}</p>
                <h2>{t('settings.mfaTitle')}</h2>
              </div>
              <StatusBadge tone={session.data.mfaSatisfied ? 'success' : 'warning'}>
                {session.data.mfaSatisfied ? t('settings.mfaAssured') : t('settings.mfaNotAssured')}
              </StatusBadge>
            </div>
            <p className="identity-muted">{t('settings.mfaNote')}</p>
            {!session.data.mfaSatisfied ? (
              <div className="identity-callout identity-callout--warning" role="note">
                {t('settings.mfaWarning')}
              </div>
            ) : null}
            <ApprovalActionForm
              action={updateMfaPolicy}
              approvalAction="identity.organization.security.update"
              resourceId="organization"
              className="identity-form identity-form--mfa"
              submitLabel={t('settings.updateMfaPolicy')}
              finishLabel={t('settings.updateMfaPolicyNow')}
              disabled={!session.data.mfaSatisfied}
            >
              <fieldset className="identity-radio-group">
                <legend>{t('settings.mfaRequirement')}</legend>
                <MfaOption
                  value="OPTIONAL"
                  current={organization.data.mfaPolicy}
                  title={t('settings.mfa.optional.title')}
                  detail={t('settings.mfa.optional.detail')}
                />
                <MfaOption
                  value="REQUIRED_FOR_PRIVILEGED"
                  current={organization.data.mfaPolicy}
                  title={t('settings.mfa.privileged.title')}
                  detail={t('settings.mfa.privileged.detail')}
                />
                <MfaOption
                  value="REQUIRED_FOR_ALL"
                  current={organization.data.mfaPolicy}
                  title={t('settings.mfa.all.title')}
                  detail={t('settings.mfa.all.detail')}
                />
              </fieldset>
              <div className="identity-actions-row">
                <a className="ds-button ds-button--secondary" href="/approvals">
                  {t('settings.openApprovals')}
                </a>
              </div>
            </ApprovalActionForm>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function LocaleTimezoneFields({
  prefix,
  uiLocale,
  locale,
  timezone,
}: {
  prefix: string;
  uiLocale: Locale;
  locale: string;
  timezone: string;
}) {
  return (
    <div className="identity-form-grid">
      <div className="identity-field">
        <label htmlFor={`${prefix}-locale`}>{translate(uiLocale, 'common.language')}</label>
        <select id={`${prefix}-locale`} name="locale" defaultValue={locale}>
          <option value="en">English</option>
          <option value="ar">العربية</option>
        </select>
      </div>
      <div className="identity-field">
        <label htmlFor={`${prefix}-timezone`}>{translate(uiLocale, 'settings.timezone')}</label>
        <input
          id={`${prefix}-timezone`}
          name="timezone"
          defaultValue={timezone}
          list="platform-timezones"
          required
        />
        <datalist id="platform-timezones">
          <option value="Africa/Cairo" />
          <option value="Asia/Riyadh" />
          <option value="Asia/Dubai" />
          <option value="Asia/Kuwait" />
          <option value="Asia/Qatar" />
          <option value="UTC" />
        </datalist>
      </div>
    </div>
  );
}

function MfaOption({
  value,
  current,
  title,
  detail,
}: {
  value: OrganizationView['mfaPolicy'];
  current: OrganizationView['mfaPolicy'];
  title: string;
  detail: string;
}) {
  return (
    <label className="identity-radio-card">
      <input type="radio" name="mfaPolicy" value={value} defaultChecked={current === value} />
      <span>
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
    </label>
  );
}

function firstFailure(
  locale: Locale,
  ...results: Array<{ kind: string; detail?: string }>
): string | undefined {
  const result = results.find((item) => item.kind !== 'success');
  if (!result) return undefined;
  if (result.kind === 'authentication_required') return translate(locale, 'settings.error.signIn');
  if (result.kind === 'configuration_error')
    return translate(locale, 'settings.error.notConfigured');
  return translate(locale, 'settings.error.loadFailed');
}

function memberName(locale: Locale, member: MemberList['items'][number]): string {
  return (
    [member.firstName, member.lastName].filter(Boolean).join(' ') ||
    member.email ||
    translate(locale, 'settings.unnamedMember')
  );
}
