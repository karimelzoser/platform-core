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
import { identityRequest } from '../identity-api';
import {
  deleteRole,
  inviteMember,
  revokeInvitation,
  saveRole,
  setMemberRoles,
  setMemberStatus,
} from './actions';
import { enumLabel } from '../i18n/enums';
import { formatDate, formatNumber } from '../i18n/locale';
import { translatePlural, type MessageKey, type MessageParams } from '../i18n/messages';
import { getTranslations } from '../i18n/server';

type T = (key: MessageKey, params?: MessageParams) => string;

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  revoked: 'team.message.revoked',
  invalid: 'common.message.invalid',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('team.title')} | ${t('shell.brand')}` };
}

interface MemberList {
  items: readonly {
    membershipId: string;
    userId: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    status: string;
    title: string | null;
    joinedAt: string | null;
    statusReason: string | null;
    roleCodes: readonly string[];
    roleIds: readonly string[];
  }[];
}

interface RoleList {
  items: readonly {
    id: string;
    code: string;
    name: string;
    description: string | null;
    system: boolean;
    permissionCodes: readonly string[];
  }[];
  permissions: readonly { code: string; category: string; description: string; risk: string }[];
}

interface InvitationList {
  items: readonly {
    id: string;
    email: string;
    status: string;
    expiresAt: string;
    createdAt: string;
    roleCodes: readonly string[];
  }[];
}

interface SessionView {
  membershipId: string;
  roleCodes: readonly string[];
  mfaPolicy: string;
  mfaSatisfied: boolean;
}

interface PageProps {
  searchParams: Promise<{ message?: string }>;
}

export default async function TeamPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [members, roles, invitations, session] = await Promise.all([
    identityRequest<MemberList>('/v1/identity/members'),
    identityRequest<RoleList>('/v1/identity/roles'),
    identityRequest<InvitationList>('/v1/identity/invitations'),
    identityRequest<SessionView>('/v1/session'),
  ]);

  const failure = firstFailure(members, roles, invitations, session);
  if (failure) {
    return (
      <PageShell>
        <EmptyState
          title={t('team.unavailableTitle')}
          description={t(failure)}
          action={
            <a className="ds-button ds-button--secondary" href="/organizations">
              {t('organizations.title')}
            </a>
          }
        />
      </PageShell>
    );
  }
  if (
    members.kind !== 'success' ||
    roles.kind !== 'success' ||
    invitations.kind !== 'success' ||
    session.kind !== 'success'
  )
    return null;

  const activeMembers = members.data.items.filter((member) => member.status === 'ACTIVE').length;
  const pendingInvitations = invitations.data.items.filter(
    (invite) => invite.status === 'PENDING',
  ).length;
  const customRoles = roles.data.items.filter((role) => !role.system).length;

  return (
    <PageShell aria-labelledby="team-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('team.eyebrow')}
          title={<span id="team-title">{t('team.title')}</span>}
          description={t('team.description')}
          actions={
            <>
              <a className="ds-button ds-button--secondary" href="/organizations">
                {t('shell.switchOrganization')}
              </a>
              <a className="ds-button ds-button--secondary" href="/approvals">
                {t('shell.nav.approvals')}
              </a>
              <a className="ds-button ds-button--primary" href="/settings">
                {t('shell.nav.settings')}
              </a>
            </>
          }
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}
        <div className="ds-metric-grid">
          <MetricCard
            label={t('team.metricActiveMembers')}
            value={formatNumber(locale, activeMembers)}
          />
          <MetricCard
            label={t('team.metricPendingInvitations')}
            value={formatNumber(locale, pendingInvitations)}
          />
          <MetricCard
            label={t('team.metricCustomRoles')}
            value={formatNumber(locale, customRoles)}
          />
          <MetricCard
            label={t('team.metricMfaPolicy')}
            value={enumLabel(locale, 'mfaPolicy', session.data.mfaPolicy)}
            detail={t(session.data.mfaSatisfied ? 'team.mfaSatisfied' : 'team.mfaNotSatisfied')}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('team.invitationsEyebrow')}</p>
                <h2>{t('team.inviteTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('team.approvalSensitive')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('team.inviteHelp')}</p>
            <ApprovalActionForm
              action={inviteMember}
              approvalAction="identity.organization.invitation.create"
              resourceId="invitation"
              className="identity-form identity-form--inline"
              submitLabel={t('team.createInvitation')}
              finishLabel={t('team.createInvitationNow')}
            >
              <div className="identity-field">
                <label htmlFor="invite-email">{t('common.email')}</label>
                <input id="invite-email" name="email" type="email" required autoComplete="email" />
              </div>
              <div className="identity-field">
                <label htmlFor="invite-role">{t('team.role')}</label>
                <select id="invite-role" name="roleId" required defaultValue="">
                  <option value="" disabled>
                    {t('team.selectRole')}
                  </option>
                  {roles.data.items.map((role) => (
                    <option key={role.id} value={role.id}>
                      {role.name}
                      {role.system ? t('team.systemSuffix') : ''}
                    </option>
                  ))}
                </select>
              </div>
            </ApprovalActionForm>
            {invitations.data.items.length ? (
              <div className="identity-table-wrap">
                <table className="identity-table">
                  <thead>
                    <tr>
                      <th>{t('common.email')}</th>
                      <th>{t('common.roles')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('common.expires')}</th>
                      <th>{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invitations.data.items.map((invite) => (
                      <tr key={invite.id}>
                        <td data-label={t('common.email')}>
                          <bdi>{invite.email}</bdi>
                        </td>
                        <td data-label={t('common.roles')}>{invite.roleCodes.join(', ') || '—'}</td>
                        <td data-label={t('common.status')}>
                          <StatusBadge tone={statusTone(invite.status)}>
                            {enumLabel(locale, 'invitationStatus', invite.status)}
                          </StatusBadge>
                        </td>
                        <td data-label={t('common.expires')}>
                          {formatDate(locale, invite.expiresAt)}
                        </td>
                        <td data-label={t('common.action')}>
                          {invite.status === 'PENDING' ? (
                            <form action={revokeInvitation}>
                              <input type="hidden" name="invitationId" value={invite.id} />
                              <button className="ds-button ds-button--secondary" type="submit">
                                {t('team.revoke')}
                              </button>
                            </form>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState
                title={t('team.noInvitationsTitle')}
                description={t('team.noInvitationsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('team.membersEyebrow')}</p>
                <h2>{t('team.membersTitle')}</h2>
              </div>
              <StatusBadge tone="info">{t('team.lastOwnerProtected')}</StatusBadge>
            </div>
            <div className="identity-member-grid">
              {members.data.items.map((member) => (
                <article className="identity-member-card" key={member.membershipId}>
                  <div className="identity-card-heading">
                    <div>
                      <h3>
                        <bdi>{memberName(member, t)}</bdi>
                      </h3>
                      <p className="identity-muted">
                        {member.email ? <bdi>{member.email}</bdi> : t('team.noEmail')}
                      </p>
                    </div>
                    <StatusBadge tone={statusTone(member.status)}>
                      {enumLabel(locale, 'memberStatus', member.status)}
                    </StatusBadge>
                  </div>
                  <div className="identity-role-list">
                    {member.roleCodes.map((role) => (
                      <StatusBadge key={role} tone="neutral">
                        {role}
                      </StatusBadge>
                    ))}
                  </div>
                  <ApprovalActionForm
                    action={setMemberRoles}
                    approvalAction="identity.organization.member.roles.update"
                    resourceId={member.membershipId}
                    className="identity-form identity-form--compact"
                    submitLabel={t('team.updateRoles')}
                    finishLabel={t('team.updateRolesNow')}
                    submitClassName="ds-button ds-button--secondary"
                  >
                    <input type="hidden" name="membershipId" value={member.membershipId} />
                    <div className="identity-field">
                      <label htmlFor={`roles-${member.membershipId}`}>
                        {t('team.assignedRoles')}
                      </label>
                      <select
                        id={`roles-${member.membershipId}`}
                        name="roleIds"
                        multiple
                        defaultValue={[...member.roleIds]}
                      >
                        {roles.data.items.map((role) => (
                          <option key={role.id} value={role.id}>
                            {role.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </ApprovalActionForm>
                  {member.membershipId !== session.data.membershipId ? (
                    <ApprovalActionForm
                      action={setMemberStatus}
                      approvalAction="identity.organization.member.status.update"
                      resourceId={member.membershipId}
                      className="identity-form identity-form--compact"
                      submitLabel={t('team.updateStatus')}
                      finishLabel={t('team.updateStatusNow')}
                      submitClassName="ds-button ds-button--secondary"
                    >
                      <input type="hidden" name="membershipId" value={member.membershipId} />
                      <div className="identity-field">
                        <label htmlFor={`status-${member.membershipId}`}>
                          {t('common.status')}
                        </label>
                        <select
                          id={`status-${member.membershipId}`}
                          name="status"
                          defaultValue={member.status === 'REMOVED' ? 'ACTIVE' : member.status}
                        >
                          <option value="ACTIVE">
                            {enumLabel(locale, 'memberStatus', 'ACTIVE')}
                          </option>
                          <option value="SUSPENDED">
                            {enumLabel(locale, 'memberStatus', 'SUSPENDED')}
                          </option>
                          <option value="REMOVED">
                            {enumLabel(locale, 'memberStatus', 'REMOVED')}
                          </option>
                        </select>
                      </div>
                    </ApprovalActionForm>
                  ) : (
                    <p className="identity-muted">{t('team.currentMembership')}</p>
                  )}
                </article>
              ))}
            </div>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('team.rolesEyebrow')}</p>
                <h2>{t('team.roleEditorTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('team.approvalSensitive')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('team.rolesHelp')}</p>
            <div className="identity-role-editor-grid">
              {roles.data.items.map((role) =>
                role.system ? (
                  <article className="identity-role-card" key={role.id}>
                    <div className="identity-card-heading">
                      <div>
                        <h3>{role.name}</h3>
                        <p className="identity-muted">{role.code}</p>
                      </div>
                      <StatusBadge tone="info">{t('team.system')}</StatusBadge>
                    </div>
                    <p>{role.description ?? t('team.builtInRole')}</p>
                    <details>
                      <summary>
                        {translatePlural(locale, 'team.permissions', role.permissionCodes.length)}
                      </summary>
                      <code className="identity-code-list">{role.permissionCodes.join('\n')}</code>
                    </details>
                  </article>
                ) : (
                  <RoleEditor role={role} key={role.id} t={t} />
                ),
              )}
              <RoleEditor t={t} />
            </div>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}

function RoleEditor({ role, t }: { role?: RoleList['items'][number]; t: T }) {
  return (
    <article className="identity-role-card">
      <ApprovalActionForm
        action={saveRole}
        approvalAction={
          role ? 'identity.organization.role.update' : 'identity.organization.role.create'
        }
        resourceId={role?.id ?? 'new-role'}
        className="identity-form identity-form--compact"
        submitLabel={role ? t('team.saveRole') : t('team.createRole')}
        finishLabel={role ? t('team.saveRoleNow') : t('team.createRoleNow')}
      >
        {role ? <input type="hidden" name="roleId" value={role.id} /> : null}
        <div className="identity-card-heading">
          <h3>{role ? t('team.editRole', { name: role.name }) : t('team.newCustomRole')}</h3>
          {role ? <StatusBadge>{t('team.custom')}</StatusBadge> : null}
        </div>
        <div className="identity-field">
          <label>
            {t('team.code')}
            <input
              name="code"
              required
              defaultValue={role?.code ?? ''}
              pattern="[a-z][a-z0-9_-]{1,62}"
            />
          </label>
        </div>
        <div className="identity-field">
          <label>
            {t('team.name')}
            <input name="name" required defaultValue={role?.name ?? ''} />
          </label>
        </div>
        <div className="identity-field">
          <label>
            {t('common.description')}
            <textarea name="description" defaultValue={role?.description ?? ''} rows={2} />
          </label>
        </div>
        <div className="identity-field">
          <label>
            {t('team.permissionCodes')}
            <textarea
              name="permissionCodes"
              defaultValue={role?.permissionCodes.join('\n') ?? ''}
              rows={7}
              placeholder={t('team.permissionCodesPlaceholder')}
            />
          </label>
        </div>
      </ApprovalActionForm>
      {role ? (
        <ApprovalActionForm
          action={deleteRole}
          approvalAction="identity.organization.role.delete"
          resourceId={role.id}
          className="identity-delete-form"
          submitLabel={t('team.deleteRole')}
          finishLabel={t('team.deleteRoleNow')}
          submitClassName="ds-button ds-button--danger"
        >
          <input type="hidden" name="roleId" value={role.id} />
        </ApprovalActionForm>
      ) : null}
    </article>
  );
}

/* Raw API detail is never echoed; role names/descriptions are API data
 * shown as returned (see docs/UX_I18N.md). */
function firstFailure(
  ...results: Array<{ kind: string; detail?: string }>
): MessageKey | undefined {
  const result = results.find((item) => item.kind !== 'success');
  if (!result) return undefined;
  if (result.kind === 'authentication_required') return 'common.message.signIn';
  if (result.kind === 'configuration_error') return 'common.message.notConfigured';
  return 'common.message.failed';
}

function memberName(member: MemberList['items'][number], t: T): string {
  return (
    [member.firstName, member.lastName].filter(Boolean).join(' ') ||
    member.email ||
    t('team.unnamedMember')
  );
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['ACTIVE', 'ACCEPTED'].includes(status)) return 'success';
  if (['PENDING', 'INVITED'].includes(status)) return 'warning';
  if (['SUSPENDED', 'EXPIRED'].includes(status)) return 'warning';
  if (['REMOVED', 'REVOKED'].includes(status)) return 'danger';
  return 'neutral';
}
