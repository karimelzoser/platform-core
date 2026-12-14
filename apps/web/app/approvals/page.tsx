import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { formatDateTime, type Locale } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { decideApproval } from './actions';
import { approvalActionLabel, approvalResourceLabel, approvalStatusLabel } from './approval-labels';
import { ExecuteMergeForm } from './execute-merge-form';
import { ExecuteSlaPolicyArchiveForm } from './execute-sla-policy-archive-form';
import { ExecuteSlaPolicyForm } from './execute-sla-policy-form';
import { ExecuteProviderActionForm } from './execute-provider-action-form';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('approvals.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Approval {
  id: string;
  action: string;
  permission: string | null;
  risk: string | null;
  resource_type: string;
  resource_id: string;
  status: string;
  requested_by: string | null;
  decided_by: string | null;
  requested_by_name?: string | null;
  decided_by_name?: string | null;
  expires_at: string;
}

export default async function ApprovalsPage() {
  const { locale, t } = await getTranslations();
  const result = await loadApprovals();
  const waiting =
    result.kind === 'success' ? result.items.filter((item) => item.status === 'REQUESTED') : [];
  const decided =
    result.kind === 'success' ? result.items.filter((item) => item.status !== 'REQUESTED') : [];

  return (
    <PageShell aria-labelledby="approvals-title">
      <Stack gap="spacious">
        <PageHeader
          title={<span id="approvals-title">{t('approvals.title')}</span>}
          description={t('approvals.description')}
        />
        {result.kind === 'error' ? (
          <EmptyState title={t('approvals.unavailableTitle')} description={t(result.detail)} />
        ) : result.items.length === 0 ? (
          <EmptyState
            title={t('approvals.nothingTitle')}
            description={t('approvals.nothingDescription')}
          />
        ) : (
          <>
            {waiting.length ? (
              <SurfaceCard>
                <Stack>
                  <h2 className="identity-section-heading">{t('approvals.waiting')}</h2>
                  {waiting.map((approval) => (
                    <ApprovalRow approval={approval} key={approval.id} locale={locale} t={t} />
                  ))}
                </Stack>
              </SurfaceCard>
            ) : null}
            {decided.length ? (
              <SurfaceCard>
                <Stack>
                  <h2 className="identity-section-heading">{t('approvals.decided')}</h2>
                  {decided.map((approval) => (
                    <ApprovalRow approval={approval} key={approval.id} locale={locale} t={t} />
                  ))}
                </Stack>
              </SurfaceCard>
            ) : null}
          </>
        )}
      </Stack>
    </PageShell>
  );
}

function ApprovalRow({
  approval,
  locale,
  t,
}: {
  approval: Approval;
  locale: Locale;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  return (
    <article className="identity-member-card">
      <div className="identity-card-heading">
        <div>
          <h3>{approvalActionLabel(approval.action, locale)}</h3>
          <p className="identity-muted">
            {approvalResourceLabel(approval.resource_type, locale)}
            {approval.requested_by ? (
              <>
                {' · '}
                {t('approvals.askedBy', {
                  name: approval.requested_by_name ?? approval.requested_by,
                })}
              </>
            ) : null}
            {approval.decided_by ? (
              <>
                {' · '}
                {t('approvals.decidedBy', {
                  name: approval.decided_by_name ?? approval.decided_by,
                })}
              </>
            ) : null}
          </p>
          <p className="identity-muted">
            {approval.status === 'REQUESTED'
              ? t('approvals.expires', { date: formatDateTime(locale, approval.expires_at) })
              : approvalStatusLabel(approval.status, locale)}
          </p>
        </div>
        <StatusBadge tone={statusTone(approval.status)}>
          {approvalStatusLabel(approval.status, locale)}
        </StatusBadge>
      </div>

      {approval.status === 'REQUESTED' ? (
        <form action={decideApproval} className="identity-actions-row">
          <input type="hidden" name="approvalId" value={approval.id} />
          <button
            className="ds-button ds-button--primary"
            name="decision"
            value="APPROVED"
            type="submit"
          >
            {t('approvals.approve')}
          </button>
          <button
            className="ds-button ds-button--secondary"
            name="decision"
            value="REJECTED"
            type="submit"
          >
            {t('approvals.reject')}
          </button>
        </form>
      ) : null}

      {approval.status === 'APPROVED' ? <FinishAction approval={approval} t={t} /> : null}
    </article>
  );
}

/*
 * After approval, the person who asked finishes the action. A few actions
 * finish right here in one click; campaign actions finish on the campaign,
 * where the requester already is — no ID to copy either way.
 */
function FinishAction({
  approval,
  t,
}: {
  approval: Approval;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  if (approval.action === 'crm.customer.merge')
    return <ExecuteMergeForm approvalId={approval.id} />;
  if (approval.action === 'tickets.sla_policy.create')
    return <ExecuteSlaPolicyForm approvalId={approval.id} />;
  if (approval.action === 'tickets.sla_policy.archive')
    return <ExecuteSlaPolicyArchiveForm approvalId={approval.id} />;
  if (approval.action === 'integrations.provider_action.request')
    return <ExecuteProviderActionForm approvalId={approval.id} />;
  if (approval.action.startsWith('campaigns.campaign.')) {
    return (
      <p className="identity-muted">
        {t('approvals.finishOnCampaign')} <a href="/campaigns">{t('approvals.openCampaigns')}</a>
      </p>
    );
  }
  return <p className="identity-muted">{t('approvals.finishWhereStarted')}</p>;
}

function statusTone(status: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (status === 'APPROVED') return 'success';
  if (status === 'REQUESTED') return 'warning';
  if (status === 'REJECTED' || status === 'EXPIRED') return 'danger';
  return 'neutral';
}

async function loadApprovals(): Promise<
  | { kind: 'success'; items: Approval[] }
  | {
      kind: 'error';
      detail: Extract<
        MessageKey,
        'approvals.error.signInFirst' | 'approvals.error.unavailable' | 'approvals.error.loadFailed'
      >;
    }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId) return { kind: 'error', detail: 'approvals.error.signInFirst' };
  if (!baseUrl) return { kind: 'error', detail: 'approvals.error.unavailable' };
  try {
    const response = await fetch(new URL('/v1/approvals', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
      cache: 'no-store',
    });
    if (!response.ok) return { kind: 'error', detail: 'approvals.error.loadFailed' };
    return { kind: 'success', items: (await response.json()) as Approval[] };
  } catch {
    return { kind: 'error', detail: 'approvals.error.unavailable' };
  }
}
