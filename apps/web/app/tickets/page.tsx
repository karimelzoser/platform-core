import { cookies } from 'next/headers';
import {
  assigneeParam,
  enumParam,
  hasActiveFilters,
  listPageHref,
  safeOffset,
  searchParam,
  showingLabel,
} from '../list-page';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, type Locale } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { CreateTicketForm } from './create-ticket-form';
import { SlaPolicyArchiveForm } from './sla-policy-archive-form';
import { SlaPolicyRequestForm } from './sla-policy-request-form';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 50;
const STATUSES = ['OPEN', 'PENDING', 'RESOLVED', 'CLOSED'] as const;
const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;

interface Ticket {
  id: string;
  title: string;
  status: string;
  priority: string;
  customerName: string | null;
  assigneeName: string | null;
  sla: {
    state: 'NONE' | 'ON_TRACK' | 'DUE_SOON' | 'BREACHED' | 'PAUSED' | 'MET';
    clock: 'FIRST_RESPONSE' | 'RESOLUTION' | null;
    dueAt: string | null;
  };
  createdAt: string;
}

interface TicketPage {
  items: Ticket[];
  total: number;
  limit: number;
  offset: number;
}

interface Assignee {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}

interface SessionAccess {
  permissions: string[];
}

interface SlaPolicy {
  id: string;
  name: string;
  priority: string;
  firstResponseMinutes: number;
  resolutionMinutes: number;
  escalationMinutes: number | null;
  active: boolean;
}

interface TicketsPageProps {
  searchParams: Promise<{
    search?: string;
    status?: string;
    priority?: string;
    assigneeId?: string;
    offset?: string;
  }>;
}

export default async function TicketsPage({ searchParams }: TicketsPageProps) {
  const query = await searchParams;
  const filters = {
    search: searchParam(query.search) || undefined,
    status: enumParam(query.status, STATUSES),
    priority: enumParam(query.priority, PRIORITIES),
    assigneeId: assigneeParam(query.assigneeId),
  };
  const offset = safeOffset(query.offset);
  const { locale, t } = await getTranslations();
  const [result, access, policies, assignees] = await Promise.all([
    loadTickets(filters, offset),
    loadAccess(),
    loadSlaPolicies(),
    loadAssignees(),
  ]);
  const filtered = hasActiveFilters(filters);
  const canCreate =
    access.kind === 'success' && access.access.permissions.includes('tickets.create');
  const canManageSla =
    access.kind === 'success' && access.access.permissions.includes('tickets.sla.manage');
  return (
    <main className="customers-page">
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('tickets.eyebrow')}</p>
          <h1>{t('tickets.title')}</h1>
          <p>{t('tickets.intro')}</p>
        </div>
      </header>
      {canCreate ? <CreateTicketForm /> : null}
      {canManageSla ? <SlaPolicyRequestForm /> : null}
      {policies.kind === 'success' && policies.items.length ? (
        <section
          className="customer-card customer-card-wide"
          aria-labelledby="sla-policies-heading"
        >
          <h2 id="sla-policies-heading">{t('tickets.slaPolicies')}</h2>
          <ul className="detail-list">
            {policies.items.map((policy) => (
              <li key={policy.id}>
                <strong>
                  {policy.name} · {enumLabel(locale, 'priority', policy.priority)}
                </strong>
                <span>
                  {t('tickets.firstResponseWithin', { minutes: policy.firstResponseMinutes })} ·{' '}
                  {t('tickets.resolutionWithin', { minutes: policy.resolutionMinutes })}
                  {policy.escalationMinutes
                    ? ` · ${t('tickets.escalateAfter', { minutes: policy.escalationMinutes })}`
                    : ''}
                </span>
                <small>{policy.active ? t('common.active') : t('common.archived')}</small>
                {canManageSla && policy.active ? (
                  <SlaPolicyArchiveForm slaPolicyId={policy.id} />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <form className="list-filters" action="/tickets" method="get" role="search">
        <label className="list-filters-search">
          {t('common.search')}
          <input
            defaultValue={filters.search ?? ''}
            name="search"
            placeholder={t('tickets.searchPlaceholder')}
            type="search"
          />
        </label>
        <label>
          {t('common.status')}
          <select defaultValue={filters.status ?? ''} name="status">
            <option value="">{t('common.all')}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {enumLabel(locale, 'ticketStatus', status)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('common.priority')}
          <select defaultValue={filters.priority ?? ''} name="priority">
            <option value="">{t('common.all')}</option>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {enumLabel(locale, 'priority', priority)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('common.assignee')}
          <select defaultValue={filters.assigneeId ?? ''} name="assigneeId">
            <option value="">{t('common.all')}</option>
            <option value="unassigned">{t('common.unassigned')}</option>
            {assignees.map((assignee) => (
              <option key={assignee.id} value={assignee.id}>
                {assigneeLabel(assignee, t('common.teamMember'))}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">{t('common.filter')}</button>
        {filtered ? (
          <a className="list-filters-clear" href="/tickets">
            {t('common.clear')}
          </a>
        ) : null}
      </form>

      {result.kind === 'success' ? (
        <>
          <p className="list-count">
            {showingLabel(result.page.offset, result.page.items.length, result.page.total, locale)}
          </p>
          {result.page.items.length ? (
            <section className="customer-card customer-card-wide">
              <ul className="list-rows">
                {result.page.items.map((ticket) => (
                  <li key={ticket.id}>
                    <div className="list-row-head">
                      <a href={`/tickets/${ticket.id}`}>{ticket.title}</a>
                      <SlaPill ticket={ticket} locale={locale} t={t} />
                    </div>
                    <div className="list-row-meta">
                      <span>{enumLabel(locale, 'ticketStatus', ticket.status)}</span>
                      <span>
                        {t('tickets.priorityValue', {
                          priority: enumLabel(locale, 'priority', ticket.priority),
                        })}
                      </span>
                      {ticket.customerName ? <span>{ticket.customerName}</span> : null}
                      <span>
                        {ticket.assigneeName
                          ? t('common.assignedTo', { name: ticket.assigneeName })
                          : t('common.unassigned')}
                      </span>
                      <span>
                        {t('tickets.createdAt', { date: formatDateTime(locale, ticket.createdAt) })}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
              <nav className="customer-pagination" aria-label={t('tickets.pagination')}>
                {offset > 0 ? (
                  <a href={listPageHref('/tickets', filters, Math.max(0, offset - PAGE_SIZE))}>
                    {t('common.previous')}
                  </a>
                ) : (
                  <span />
                )}
                {offset + result.page.items.length < result.page.total ? (
                  <a href={listPageHref('/tickets', filters, offset + PAGE_SIZE)}>
                    {t('common.next')}
                  </a>
                ) : (
                  <span />
                )}
              </nav>
            </section>
          ) : (
            <section className="state-panel customer-state">
              <h2>{filtered ? t('tickets.emptyFilteredTitle') : t('tickets.emptyTitle')}</h2>
              <p>
                {filtered ? t('tickets.emptyFilteredDescription') : t('tickets.emptyDescription')}
              </p>
            </section>
          )}
        </>
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('tickets.unavailableTitle')}</h2>
          <p>{t(result.detail)}</p>
        </section>
      )}
    </main>
  );
}

function SlaPill({
  ticket,
  locale,
  t,
}: {
  ticket: Ticket;
  locale: Locale;
  t: Awaited<ReturnType<typeof getTranslations>>['t'];
}) {
  const { state, clock, dueAt } = ticket.sla;
  if (state === 'NONE' || !dueAt)
    return <span className="sla-pill sla-pill--none">{t('tickets.sla.none')}</span>;
  const due = formatDateTime(locale, dueAt);
  const clockLabel =
    clock === 'FIRST_RESPONSE' ? t('tickets.sla.firstResponse') : t('tickets.sla.resolution');
  const label =
    state === 'BREACHED'
      ? t('tickets.sla.breached', { clock: clockLabel, date: due })
      : state === 'DUE_SOON'
        ? t('tickets.sla.dueSoon', { clock: clockLabel, date: due })
        : state === 'PAUSED'
          ? t('tickets.sla.paused', { clock: clockLabel, date: due })
          : state === 'MET'
            ? t('tickets.sla.met')
            : t('tickets.sla.due', { clock: clockLabel, date: due });
  const className =
    state === 'BREACHED'
      ? 'sla-pill sla-pill--breached'
      : state === 'DUE_SOON'
        ? 'sla-pill sla-pill--due-soon'
        : state === 'PAUSED'
          ? 'sla-pill sla-pill--paused'
          : 'sla-pill';
  return <span className={className}>{label}</span>;
}

function assigneeLabel(assignee: Assignee, fallback: string): string {
  return (
    [assignee.firstName, assignee.lastName].filter(Boolean).join(' ') || assignee.email || fallback
  );
}

async function apiFetch(path: string): Promise<Response | null> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return null;
  return fetch(new URL(path, baseUrl), {
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  });
}

async function loadAccess(): Promise<
  { kind: 'success'; access: SessionAccess } | { kind: 'error' }
> {
  try {
    const response = await apiFetch('/v1/session');
    return response?.ok
      ? { kind: 'success', access: (await response.json()) as SessionAccess }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}

async function loadTickets(
  filters: {
    search?: string | undefined;
    status?: string | undefined;
    priority?: string | undefined;
    assigneeId?: string | undefined;
  },
  offset: number,
): Promise<
  | { kind: 'success'; page: TicketPage }
  | {
      kind: 'error';
      detail: Extract<
        MessageKey,
        'common.signInFirst' | 'tickets.error.requestFailed' | 'tickets.error.unavailable'
      >;
    }
> {
  const parameters = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (filters.search) parameters.set('search', filters.search);
  if (filters.status) parameters.set('status', filters.status);
  if (filters.priority) parameters.set('priority', filters.priority);
  if (filters.assigneeId) parameters.set('assigneeId', filters.assigneeId);
  if (offset) parameters.set('offset', String(offset));
  try {
    const response = await apiFetch(`/v1/tickets?${parameters.toString()}`);
    if (!response) return { kind: 'error', detail: 'common.signInFirst' };
    return response.ok
      ? { kind: 'success', page: (await response.json()) as TicketPage }
      : { kind: 'error', detail: 'tickets.error.requestFailed' };
  } catch {
    return { kind: 'error', detail: 'tickets.error.unavailable' };
  }
}

async function loadAssignees(): Promise<Assignee[]> {
  try {
    const response = await apiFetch('/v1/tickets/assignees');
    // Assignee names need the assign permission; without it the filter
    // still offers All/Unassigned.
    return response?.ok ? ((await response.json()) as Assignee[]) : [];
  } catch {
    return [];
  }
}

async function loadSlaPolicies(): Promise<
  { kind: 'success'; items: SlaPolicy[] } | { kind: 'error' }
> {
  try {
    const response = await apiFetch('/v1/tickets/sla-policies');
    return response?.ok
      ? { kind: 'success', items: (await response.json()) as SlaPolicy[] }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}
