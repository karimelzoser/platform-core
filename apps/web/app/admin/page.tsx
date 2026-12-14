import type { Metadata } from 'next';
import Link from 'next/link';
import { ApprovalActionForm } from '../approval-action-form';
import { enumLabel } from '../i18n/enums';
import { formatNumber } from '../i18n/locale';
import { translatePlural } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { platformRequest } from '../campaigns/platform-api';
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
  disableConnection,
  pauseAllAutomations,
  removeMember,
  resendInvitation,
  revokeInvitation,
  setKillSwitch,
  setMemberRole,
} from './actions';
import {
  connectionStatusLabel,
  formatDateTime,
  healthLabel,
  healthTone,
  invitationStatusLabel,
  memberStatusLabel,
  metadataSummary,
  statusTone,
  stuckTotal,
} from './admin-format';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('admin.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Overview {
  generatedAt: string;
  organization: {
    name: string;
    slug: string;
    status: string;
    timezone: string;
    locale: string;
    mfaPolicy: string;
  } | null;
  members: {
    counts: Record<string, number>;
    total: number;
    truncated: boolean;
    items: readonly {
      membershipId: string;
      email: string | null;
      firstName: string | null;
      lastName: string | null;
      status: string;
      roleCodes: readonly string[];
    }[];
  } | null;
  roles: readonly { id: string; code: string; name: string; memberCount: number }[] | null;
  invitations: {
    counts: Record<string, number>;
    total: number;
    truncated: boolean;
    items: readonly {
      id: string;
      email: string;
      status: string;
      expiresAt: string;
      roleCodes: readonly string[];
    }[];
  } | null;
  billing: {
    planNameEn: string;
    planNameAr: string;
    status: string;
    periodEnd: string;
    implicitTrial: boolean;
  } | null;
  connections: {
    counts: Record<string, number>;
    total: number;
    truncated: boolean;
    items: readonly {
      id: string;
      connectorKey: string;
      displayName: string;
      status: string;
      healthStatus: string | null;
      lastErrorCode: string | null;
    }[];
  } | null;
  operators: {
    tenantKillSwitch: boolean;
    items: readonly {
      id: string;
      name: string;
      mode: string;
      killSwitch: boolean;
      effectiveMode: string;
    }[];
  } | null;
  automations: {
    counts: Record<string, number>;
    total: number;
    runCounts: Record<string, number>;
  } | null;
  approvals: { pending: number; oldestPendingAt: string | null } | null;
  stuckItems: {
    openDeadLetters: number;
    deadLetterProviderActions: number;
    stuckProviderActions: number;
    failedOutboxEvents: number;
    stalePendingOutboxEvents: number;
  };
  recentAudit: readonly AuditEntry[] | null;
  withheld: readonly string[];
}

interface AuditEntry {
  id: string;
  actorType: string;
  actorLabel: string | null;
  action: string;
  plainAction: string;
  resourceType: string;
  metadata: unknown;
  createdAt: string;
}

interface Health {
  checkedAt: string;
  overall: string;
  components: readonly {
    key: string;
    labelEn: string;
    labelAr: string;
    status: string;
    detail: string;
  }[];
  outbox: { pending: number; failed: number; oldestPendingAt: string | null } | null;
}

interface Session {
  permissions: readonly string[];
}

interface PageProps {
  searchParams: Promise<{
    action?: string;
    actorType?: string;
    from?: string;
    to?: string;
    offset?: string;
  }>;
}

const AUDIT_LIMIT = 25;

export default async function AdminPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const params = await searchParams;
  const overviewResult = await platformRequest<Overview>('/v1/admin/overview');
  if (overviewResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('admin.unavailableTitle')}
          description={t('admin.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const overview = overviewResult.data;

  const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0);
  const auditQuery = new URLSearchParams({ limit: String(AUDIT_LIMIT), offset: String(offset) });
  if (params.action) auditQuery.set('action', params.action);
  if (params.actorType) auditQuery.set('actorType', params.actorType);
  if (params.from) auditQuery.set('from', params.from);
  if (params.to) auditQuery.set('to', params.to);

  const [healthResult, sessionResult, auditResult] = await Promise.all([
    platformRequest<Health>('/v1/admin/health'),
    platformRequest<Session>('/v1/session'),
    platformRequest<{ items: readonly AuditEntry[]; total: number }>(
      `/v1/admin/audit?${auditQuery.toString()}`,
    ),
  ]);
  const health = healthResult.kind === 'success' ? healthResult.data : null;
  const permissions = sessionResult.kind === 'success' ? sessionResult.data.permissions : [];
  const canControl = (canonical: string) =>
    permissions.includes('admin.settings.manage') && permissions.includes(canonical);
  const audit = auditResult.kind === 'success' ? auditResult.data : null;

  const auditPageLink = (nextOffset: number) => {
    const query = new URLSearchParams(auditQuery);
    query.set('offset', String(nextOffset));
    return `/admin?${query.toString()}`;
  };

  return (
    <PageShell aria-labelledby="admin-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('admin.eyebrow')}
          title={<span id="admin-title">{t('admin.heading')}</span>}
          description={t('admin.intro')}
        />

        <div className="identity-form-grid">
          <MetricCard
            label={t('admin.metric.team')}
            value={
              overview.members
                ? translatePlural(
                    locale,
                    'admin.metric.activeMembers',
                    overview.members.counts.ACTIVE ?? 0,
                  )
                : '—'
            }
            detail={
              overview.members
                ? translatePlural(locale, 'admin.metric.membersTotal', overview.members.total)
                : t('common.noAccess')
            }
          />
          <MetricCard
            label={t('admin.metric.waitingInvitations')}
            value={overview.invitations ? (overview.invitations.counts.PENDING ?? 0) : '—'}
          />
          <MetricCard
            label={t('admin.metric.waitingApprovals')}
            value={overview.approvals ? overview.approvals.pending : '—'}
            detail={
              overview.approvals?.oldestPendingAt
                ? t('admin.metric.oldestSince', {
                    date: formatDateTime(locale, overview.approvals.oldestPendingAt),
                  })
                : undefined
            }
          />
          <MetricCard
            label={t('admin.metric.stuckItems')}
            value={stuckTotal(overview.stuckItems)}
            detail={t('admin.metric.stuckDetail', {
              deadLetters: overview.stuckItems.openDeadLetters,
              failed: overview.stuckItems.failedOutboxEvents,
            })}
          />
          <MetricCard
            label={t('admin.metric.plan')}
            value={
              overview.billing
                ? locale === 'ar'
                  ? overview.billing.planNameAr
                  : overview.billing.planNameEn
                : '—'
            }
            detail={
              overview.billing
                ? t(
                    overview.billing.implicitTrial
                      ? 'admin.metric.planTrialDetail'
                      : 'admin.metric.planDetail',
                    {
                      status: enumLabel(locale, 'billingStatus', overview.billing.status),
                      date: formatDateTime(locale, overview.billing.periodEnd),
                    },
                  )
                : t('common.noAccess')
            }
          />
          <MetricCard
            label={t('admin.metric.automationsOn')}
            value={overview.automations ? (overview.automations.counts.ENABLED ?? 0) : '—'}
            detail={
              overview.automations
                ? t('admin.metric.automationsDetail', {
                    total: overview.automations.total,
                    waiting: overview.automations.runCounts.WAITING_APPROVAL ?? 0,
                  })
                : t('common.noAccess')
            }
          />
        </div>

        {overview.organization ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <p className="ds-eyebrow">{t('admin.organizationEyebrow')}</p>
                <h2>{overview.organization.name}</h2>
              </div>
              <p className="identity-muted">
                <bdi>{overview.organization.slug}</bdi> ·{' '}
                {enumLabel(locale, 'organizationStatus', overview.organization.status)} ·{' '}
                <bdi>{overview.organization.timezone}</bdi> ·{' '}
                <bdi>{overview.organization.locale}</bdi> ·{' '}
                {t('admin.mfa', {
                  policy: enumLabel(locale, 'mfaPolicy', overview.organization.mfaPolicy),
                })}{' '}
                · <Link href="/settings">{t('admin.organizationSettings')}</Link> ·{' '}
                <Link href="/billing">{t('shell.nav.billing')}</Link> ·{' '}
                <Link href="/approvals">{t('approvals.title')}</Link>
              </p>
            </Stack>
          </SurfaceCard>
        ) : null}

        {overview.members ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <p className="ds-eyebrow">{t('admin.teamEyebrow')}</p>
                <h2>{t('admin.membersHeading')}</h2>
              </div>
              {overview.members.truncated ? (
                <p className="identity-muted">
                  {t('admin.membersTruncated', {
                    shown: overview.members.items.length,
                    total: overview.members.total,
                  })}
                </p>
              ) : null}
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('admin.membersLabel')}>
                  <thead>
                    <tr>
                      <th>{t('admin.column.member')}</th>
                      <th>{t('common.status')}</th>
                      <th>{t('common.roles')}</th>
                      <th>{t('common.change')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.members.items.map((member) => (
                      <tr key={member.membershipId}>
                        <td>
                          {[member.firstName, member.lastName].filter(Boolean).join(' ') ||
                            member.email ||
                            '—'}
                          {member.email ? (
                            <p className="identity-muted">
                              <bdi>{member.email}</bdi>
                            </p>
                          ) : null}
                        </td>
                        <td>
                          <StatusBadge tone={statusTone(member.status)}>
                            {memberStatusLabel(locale, member.status)}
                          </StatusBadge>
                        </td>
                        <td>
                          {member.roleCodes.length ? <bdi>{member.roleCodes.join(', ')}</bdi> : '—'}
                        </td>
                        <td>
                          {canControl('organization.members.manage') &&
                          member.status !== 'REMOVED' ? (
                            <div className="identity-actions-row">
                              <ApprovalActionForm
                                action={setMemberRole}
                                approvalAction="identity.organization.member.roles.update"
                                resourceId={member.membershipId}
                                submitLabel={t('admin.setRole')}
                                finishLabel={t('admin.setRoleNow')}
                                submitClassName="ds-button ds-button--secondary"
                              >
                                <input
                                  type="hidden"
                                  name="membershipId"
                                  value={member.membershipId}
                                />
                                <label>
                                  <span className="identity-muted">{t('admin.role')}</span>
                                  <select name="roleId" defaultValue="">
                                    <option value="" disabled>
                                      {t('admin.pickRole')}
                                    </option>
                                    {(overview.roles ?? []).map((role) => (
                                      <option key={role.id} value={role.id}>
                                        {role.name} ({formatNumber(locale, role.memberCount)})
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              </ApprovalActionForm>
                              <ApprovalActionForm
                                action={removeMember}
                                approvalAction="identity.organization.member.status.update"
                                resourceId={member.membershipId}
                                submitLabel={t('common.remove')}
                                finishLabel={t('admin.removeNow')}
                                submitClassName="ds-button ds-button--danger"
                              >
                                <input
                                  type="hidden"
                                  name="membershipId"
                                  value={member.membershipId}
                                />
                              </ApprovalActionForm>
                            </div>
                          ) : (
                            <span className="identity-muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {overview.invitations && overview.invitations.items.length > 0 ? (
                <>
                  <h3>{t('admin.invitationsHeading')}</h3>
                  <div className="identity-table-wrap">
                    <table className="identity-table" aria-label={t('admin.invitationsLabel')}>
                      <thead>
                        <tr>
                          <th>{t('common.email')}</th>
                          <th>{t('common.status')}</th>
                          <th>{t('common.roles')}</th>
                          <th>{t('common.expires')}</th>
                          <th>{t('common.change')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.invitations.items.map((invitation) => (
                          <tr key={invitation.id}>
                            <td>
                              <bdi>{invitation.email}</bdi>
                            </td>
                            <td>
                              <StatusBadge tone={statusTone(invitation.status)}>
                                {invitationStatusLabel(locale, invitation.status)}
                              </StatusBadge>
                            </td>
                            <td>
                              {invitation.roleCodes.length ? (
                                <bdi>{invitation.roleCodes.join(', ')}</bdi>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td>{formatDateTime(locale, invitation.expiresAt)}</td>
                            <td>
                              {canControl('organization.members.invite') &&
                              ['PENDING', 'EXPIRED'].includes(invitation.status) ? (
                                <div className="identity-actions-row">
                                  <ApprovalActionForm
                                    action={resendInvitation}
                                    approvalAction="identity.organization.invitation.resend"
                                    resourceId={invitation.id}
                                    submitLabel={t('admin.resend')}
                                    finishLabel={t('admin.resendNow')}
                                    submitClassName="ds-button ds-button--secondary"
                                  >
                                    <input
                                      type="hidden"
                                      name="invitationId"
                                      value={invitation.id}
                                    />
                                  </ApprovalActionForm>
                                  {invitation.status === 'PENDING' ? (
                                    <ApprovalActionForm
                                      action={revokeInvitation}
                                      approvalAction="identity.organization.invitation.revoke"
                                      resourceId={invitation.id}
                                      submitLabel={t('admin.revoke')}
                                      submitClassName="ds-button ds-button--danger"
                                    >
                                      <input
                                        type="hidden"
                                        name="invitationId"
                                        value={invitation.id}
                                      />
                                    </ApprovalActionForm>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="identity-muted">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : null}
            </Stack>
          </SurfaceCard>
        ) : null}

        {overview.connections ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <p className="ds-eyebrow">{t('admin.connectionsEyebrow')}</p>
                <h2>{t('admin.connectionsHeading')}</h2>
              </div>
              {overview.connections.items.length === 0 ? (
                <p className="identity-muted">
                  {t('admin.noConnections')}{' '}
                  <Link href="/integrations">{t('shell.nav.integrations')}</Link>.
                </p>
              ) : (
                <div className="identity-table-wrap">
                  <table className="identity-table" aria-label={t('admin.connectionsLabel')}>
                    <thead>
                      <tr>
                        <th>{t('admin.column.connection')}</th>
                        <th>{t('common.status')}</th>
                        <th>{t('admin.column.health')}</th>
                        <th>{t('common.change')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.connections.items.map((connection) => (
                        <tr key={connection.id}>
                          <td>
                            {connection.displayName}
                            <p className="identity-muted">
                              <bdi>{connection.connectorKey}</bdi>
                            </p>
                          </td>
                          <td>
                            <StatusBadge tone={statusTone(connection.status)}>
                              {connectionStatusLabel(locale, connection.status)}
                            </StatusBadge>
                            {connection.lastErrorCode ? (
                              <p className="identity-muted">
                                <bdi>{connection.lastErrorCode}</bdi>
                              </p>
                            ) : null}
                          </td>
                          <td>
                            {connection.healthStatus ? (
                              <StatusBadge tone={statusTone(connection.healthStatus)}>
                                {connectionStatusLabel(locale, connection.healthStatus)}
                              </StatusBadge>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td>
                            {canControl('integrations.manage') &&
                            connection.status !== 'DISCONNECTED' &&
                            connection.status !== 'REVOKED' ? (
                              <ApprovalActionForm
                                action={disableConnection}
                                approvalAction="integrations.connection.disconnect"
                                resourceId={connection.id}
                                submitLabel={t('admin.disconnect')}
                                finishLabel={t('admin.disconnectNow')}
                                submitClassName="ds-button ds-button--danger"
                              >
                                <input type="hidden" name="connectionId" value={connection.id} />
                              </ApprovalActionForm>
                            ) : (
                              <span className="identity-muted">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Stack>
          </SurfaceCard>
        ) : null}

        {overview.operators ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <p className="ds-eyebrow">{t('admin.operatorsEyebrow')}</p>
                <h2>
                  {t(
                    overview.operators.tenantKillSwitch
                      ? 'admin.aiStoppedHeading'
                      : 'admin.aiAllowedHeading',
                  )}
                </h2>
              </div>
              {canControl('ai.operators.manage') ? (
                <ApprovalActionForm
                  action={setKillSwitch}
                  approvalAction="ai.operator.tenant_kill_switch.set"
                  resourceId="tenant"
                  submitLabel={t(
                    overview.operators.tenantKillSwitch ? 'admin.allowAiAgain' : 'admin.stopAllAi',
                  )}
                  finishLabel={t('admin.allowAiNow')}
                  submitClassName={
                    overview.operators.tenantKillSwitch
                      ? 'ds-button ds-button--primary'
                      : 'ds-button ds-button--danger'
                  }
                >
                  <input
                    type="hidden"
                    name="on"
                    value={overview.operators.tenantKillSwitch ? 'false' : 'true'}
                  />
                </ApprovalActionForm>
              ) : null}
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('admin.operatorsLabel')}>
                  <thead>
                    <tr>
                      <th>{t('admin.column.operator')}</th>
                      <th>{t('admin.column.mode')}</th>
                      <th>{t('admin.column.effective')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.operators.items.map((operator) => (
                      <tr key={operator.id}>
                        <td>{operator.name}</td>
                        <td>
                          {enumLabel(locale, 'operatorMode', operator.mode)}
                          {operator.killSwitch ? ` · ${t('admin.killSwitchOn')}` : ''}
                        </td>
                        <td>
                          <StatusBadge
                            tone={operator.effectiveMode === 'OFF' ? 'neutral' : 'success'}
                          >
                            {enumLabel(locale, 'operatorMode', operator.effectiveMode)}
                          </StatusBadge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="identity-muted">
                {t('admin.operatorsNote')} <Link href="/operators">{t('shell.nav.operators')}</Link>
                . {t('admin.operatorsNoteTail')}
              </p>
            </Stack>
          </SurfaceCard>
        ) : null}

        {overview.automations ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <p className="ds-eyebrow">{t('admin.automationsEyebrow')}</p>
                <h2>
                  {t('admin.automationsSummary', {
                    on: overview.automations.counts.ENABLED ?? 0,
                    off: overview.automations.counts.DISABLED ?? 0,
                    drafts: overview.automations.counts.DRAFT ?? 0,
                  })}
                </h2>
              </div>
              {canControl('automation.workflows.publish') &&
              (overview.automations.counts.ENABLED ?? 0) > 0 ? (
                <ApprovalActionForm
                  action={pauseAllAutomations}
                  approvalAction="automation.automations.pause_all"
                  resourceId="tenant"
                  submitLabel={t('admin.pauseAll')}
                  finishLabel={t('admin.pauseAllNow')}
                  submitClassName="ds-button ds-button--danger"
                />
              ) : null}
              <p className="identity-muted">
                {t('admin.automationsNote')}{' '}
                <Link href="/automations">{t('shell.nav.automations')}</Link>{' '}
                {t('admin.automationsNoteTail')}
              </p>
            </Stack>
          </SurfaceCard>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <p className="ds-eyebrow">{t('admin.healthEyebrow')}</p>
              <h2>
                {health ? (
                  <>
                    {t('admin.healthOverall')}{' '}
                    <StatusBadge tone={healthTone(health.overall)}>
                      {healthLabel(locale, health.overall)}
                    </StatusBadge>
                  </>
                ) : (
                  t('admin.healthUnavailable')
                )}
              </h2>
            </div>
            {health ? (
              <>
                <div className="identity-table-wrap">
                  <table className="identity-table" aria-label={t('admin.healthLabel')}>
                    <thead>
                      <tr>
                        <th>{t('admin.column.part')}</th>
                        <th>{t('common.status')}</th>
                        <th>{t('common.details')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {health.components.map((component) => (
                        <tr key={component.key}>
                          <td>{locale === 'ar' ? component.labelAr : component.labelEn}</td>
                          <td>
                            <StatusBadge tone={healthTone(component.status)}>
                              {healthLabel(locale, component.status)}
                            </StatusBadge>
                          </td>
                          <td>{component.detail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="identity-muted">
                  {t('admin.healthChecked', { date: formatDateTime(locale, health.checkedAt) })}
                  {health.outbox
                    ? ` ${t('admin.healthOutbox', {
                        pending: health.outbox.pending,
                        failed: health.outbox.failed,
                      })}${health.outbox.oldestPendingAt ? ` · ${t('admin.healthOutboxOldest', { date: formatDateTime(locale, health.outbox.oldestPendingAt) })}` : ''}.`
                    : ''}
                </p>
              </>
            ) : (
              <p className="identity-muted">{t('admin.healthFailedNote')}</p>
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <p className="ds-eyebrow">{t('admin.auditEyebrow')}</p>
              <h2>{t('admin.auditHeading')}</h2>
            </div>
            <form method="get" action="/admin" className="identity-form-grid">
              <div className="identity-field">
                <label htmlFor="audit-action">{t('admin.auditActionStarts')}</label>
                <input
                  id="audit-action"
                  name="action"
                  defaultValue={params.action ?? ''}
                  placeholder="identity.organization"
                />
              </div>
              <div className="identity-field">
                <label htmlFor="audit-actor">{t('admin.auditActorType')}</label>
                <select id="audit-actor" name="actorType" defaultValue={params.actorType ?? ''}>
                  <option value="">{t('admin.auditAnyone')}</option>
                  <option value="USER">{enumLabel(locale, 'actorType', 'USER')}</option>
                  <option value="AI">{enumLabel(locale, 'actorType', 'AI')}</option>
                  <option value="SYSTEM">{enumLabel(locale, 'actorType', 'SYSTEM')}</option>
                  <option value="SERVICE">{enumLabel(locale, 'actorType', 'SERVICE')}</option>
                  <option value="INTEGRATION">
                    {enumLabel(locale, 'actorType', 'INTEGRATION')}
                  </option>
                </select>
              </div>
              <div className="identity-field">
                <label htmlFor="audit-from">{t('admin.auditFrom')}</label>
                <input id="audit-from" name="from" type="date" defaultValue={params.from ?? ''} />
              </div>
              <div className="identity-field">
                <label htmlFor="audit-to">{t('admin.auditTo')}</label>
                <input id="audit-to" name="to" type="date" defaultValue={params.to ?? ''} />
              </div>
              <div className="identity-field">
                <span aria-hidden="true">{String.fromCharCode(160)}</span>
                <button type="submit" className="ds-button ds-button--primary">
                  {t('common.filter')}
                </button>
              </div>
            </form>
            {audit ? (
              audit.items.length === 0 ? (
                <p className="identity-muted">{t('admin.auditEmpty')}</p>
              ) : (
                <>
                  <p className="identity-muted">
                    {t('admin.auditCount', {
                      total: audit.total,
                      from: offset + 1,
                      to: Math.min(offset + audit.items.length, audit.total),
                    })}
                  </p>
                  <div className="identity-table-wrap">
                    <table className="identity-table" aria-label={t('admin.auditLabel')}>
                      <thead>
                        <tr>
                          <th>{t('admin.column.when')}</th>
                          <th>{t('admin.column.what')}</th>
                          <th>{t('admin.column.who')}</th>
                          <th>{t('common.details')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {audit.items.map((entry) => (
                          <tr key={entry.id}>
                            <td>{formatDateTime(locale, entry.createdAt)}</td>
                            <td>
                              {entry.plainAction}
                              <p className="identity-muted">
                                <bdi>{entry.action}</bdi>
                              </p>
                            </td>
                            <td>
                              {entry.actorLabel ?? enumLabel(locale, 'actorType', entry.actorType)}
                            </td>
                            <td>{metadataSummary(entry.metadata)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="identity-actions-row">
                    {offset > 0 ? (
                      <a
                        className="ds-button ds-button--secondary"
                        href={auditPageLink(Math.max(0, offset - AUDIT_LIMIT))}
                      >
                        {t('admin.newer')}
                      </a>
                    ) : null}
                    {offset + audit.items.length < audit.total ? (
                      <a
                        className="ds-button ds-button--secondary"
                        href={auditPageLink(offset + AUDIT_LIMIT)}
                      >
                        {t('admin.older')}
                      </a>
                    ) : null}
                  </div>
                </>
              )
            ) : (
              <p className="identity-muted">{t('admin.auditUnavailable')}</p>
            )}
          </Stack>
        </SurfaceCard>

        {overview.withheld.length > 0 ? (
          <p className="identity-muted">
            {t('admin.withheld')} <bdi>{overview.withheld.join(', ')}</bdi>.
          </p>
        ) : null}
      </Stack>
    </PageShell>
  );
}
