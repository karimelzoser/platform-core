import { cookies } from 'next/headers';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, type Locale } from '../../i18n/locale';
import { translate } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { TicketMutationForms } from './ticket-mutation-forms';

export const dynamic = 'force-dynamic';

interface TicketDetail {
  id: string;
  title: string;
  status: string;
  priority: string;
  customerId: string | null;
  conversationId: string | null;
  assignedTo: string | null;
  resolvedAt: string | null;
  firstResponseDueAt: string | null;
  resolutionDueAt: string | null;
  firstResponseAt: string | null;
  slaPausedAt: string | null;
  slaPolicyId: string | null;
  createdAt: string;
  updatedAt: string;
  comments: Array<{
    id: string;
    authorId: string | null;
    body: string;
    visibility: string;
    createdAt: string;
  }>;
  slaEvents: Array<{
    id: string;
    eventType: string;
    occurredAt: string;
  }>;
}

interface SessionAccess {
  permissions: string[];
}

interface Assignee {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}

export default async function TicketPage({ params }: { params: Promise<{ ticketId: string }> }) {
  const { locale, t } = await getTranslations();
  const { ticketId } = await params;
  const [result, access, assignees] = await Promise.all([
    loadTicket(locale, ticketId),
    loadAccess(),
    loadAssignees(),
  ]);
  const permissions = access.kind === 'success' ? access.access.permissions : [];
  return (
    <main className="customers-page">
      <a className="back-link" href="/tickets">
        {t('ticketDetail.back')}
      </a>
      {result.kind === 'success' ? (
        <>
          <header className="customer-profile-header">
            <div>
              <p className="eyebrow">{t('tickets.eyebrow')}</p>
              <h1>{result.ticket.title}</h1>
              <p>
                {enumLabel(locale, 'ticketStatus', result.ticket.status)} ·{' '}
                {enumLabel(locale, 'priority', result.ticket.priority)}
              </p>
            </div>
          </header>
          <section
            className="customer-card customer-card-wide"
            aria-labelledby="ticket-links-heading"
          >
            <h2 id="ticket-links-heading">{t('ticketDetail.linkedRecords')}</h2>
            <ul className="detail-list">
              <li>
                <strong>{t('ticketDetail.customer')}</strong>
                {result.ticket.customerId ? (
                  <a href={`/customers/${result.ticket.customerId}`}>
                    {t('ticketDetail.openCustomer')}
                  </a>
                ) : (
                  <span>{t('ticketDetail.notLinked')}</span>
                )}
              </li>
              <li>
                <strong>{t('ticketDetail.conversation')}</strong>
                {result.ticket.conversationId ? (
                  <a href={`/inbox/${result.ticket.conversationId}`}>
                    {t('ticketDetail.openConversation')}
                  </a>
                ) : (
                  <span>{t('ticketDetail.notLinked')}</span>
                )}
              </li>
            </ul>
          </section>
          <TicketMutationForms
            ticket={result.ticket}
            permissions={permissions}
            assignees={assignees.kind === 'success' ? assignees.items : []}
          />
          {result.ticket.slaPolicyId ? (
            <section
              className="customer-card customer-card-wide"
              aria-labelledby="ticket-sla-heading"
            >
              <h2 id="ticket-sla-heading">SLA</h2>
              <ul className="detail-list">
                <li>
                  <strong>{t('ticketDetail.firstResponse')}</strong>
                  <span>
                    {result.ticket.firstResponseAt
                      ? t('ticketDetail.responded', {
                          date: formatDateTime(locale, result.ticket.firstResponseAt),
                        })
                      : formatDue(locale, result.ticket.firstResponseDueAt)}
                  </span>
                </li>
                <li>
                  <strong>{t('ticketDetail.resolution')}</strong>
                  <span>{formatDue(locale, result.ticket.resolutionDueAt)}</span>
                </li>
              </ul>
              {result.ticket.slaEvents.length ? (
                <ul className="detail-list">
                  {result.ticket.slaEvents.map((event) => (
                    <li key={event.id}>
                      <strong>{enumLabel(locale, 'slaEvent', event.eventType)}</strong>
                      <small>{formatDateTime(locale, event.occurredAt)}</small>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
          <section
            className="customer-card customer-card-wide"
            aria-labelledby="ticket-comments-heading"
          >
            <h2 id="ticket-comments-heading">{t('ticketDetail.timeline')}</h2>
            {result.ticket.comments.length ? (
              <ul className="detail-list">
                {result.ticket.comments.map((comment) => (
                  <li key={comment.id}>
                    <strong>{enumLabel(locale, 'ticketVisibility', comment.visibility)}</strong>
                    <span>{comment.body}</span>
                    <small>
                      {formatDateTime(locale, comment.createdAt)}
                      {comment.authorId ? (
                        <>
                          {' · '}
                          <bdi>{comment.authorId}</bdi>
                        </>
                      ) : null}
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{t('ticketDetail.noComments')}</p>
            )}
          </section>
        </>
      ) : (
        <section className="state-panel customer-state">
          <h1>{t('ticketDetail.unavailable')}</h1>
          <p>{result.detail}</p>
        </section>
      )}
    </main>
  );
}

function formatDue(locale: Locale, value: string | null): string {
  return value
    ? translate(locale, 'ticketDetail.due', { date: formatDateTime(locale, value) })
    : translate(locale, 'ticketDetail.noSlaPolicy');
}

async function loadAccess(): Promise<
  { kind: 'success'; access: SessionAccess } | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/session', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', access: (await response.json()) as SessionAccess }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function loadAssignees(): Promise<
  { kind: 'success'; items: Assignee[] } | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/tickets/assignees', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', items: (await response.json()) as Assignee[] }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function loadTicket(
  locale: Locale,
  ticketId: string,
): Promise<{ kind: 'success'; ticket: TicketDetail } | { kind: 'error'; detail: string }> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { kind: 'error', detail: translate(locale, 'ticketDetail.error.signIn') };
  try {
    const response = await fetch(new URL(`/v1/tickets/${encodeURIComponent(ticketId)}`, baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    if (response.status === 404)
      return { kind: 'error', detail: translate(locale, 'ticketDetail.error.notFound') };
    return response.ok
      ? { kind: 'success', ticket: (await response.json()) as TicketDetail }
      : { kind: 'error', detail: translate(locale, 'ticketDetail.error.loadFailed') };
  } catch {
    return { kind: 'error', detail: translate(locale, 'ticketDetail.error.unavailable') };
  }
}
