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
import { formatDateTime } from '../i18n/locale';
import { translatePlural } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { setConversationReadState } from './actions';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 50;
const STATUSES = ['OPEN', 'PENDING', 'CLOSED'] as const;
const CHANNELS = ['EMAIL', 'WHATSAPP', 'INSTAGRAM', 'MESSENGER', 'WEB_CHAT', 'API'] as const;
const READ_STATES = ['UNREAD', 'READ'] as const;

interface Conversation {
  id: string;
  channel: string;
  status: string;
  mode: string;
  lastMessageAt: string | null;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  assignedTo: string | null;
  assigneeName: string | null;
  lastMessagePreview: string | null;
  lastMessageDirection: string | null;
  unansweredInboundCount: number;
  isUnread: boolean;
  lastReadAt: string | null;
}

interface ConversationPage {
  items: Conversation[];
  total: number;
  unreadTotal: number;
  limit: number;
  offset: number;
}

interface Assignee {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
}

interface InboxPageProps {
  searchParams: Promise<{
    search?: string;
    status?: string;
    channel?: string;
    assigneeId?: string;
    readState?: string;
    offset?: string;
  }>;
}

export default async function InboxPage({ searchParams }: InboxPageProps) {
  const query = await searchParams;
  const filters = {
    search: searchParam(query.search) || undefined,
    status: enumParam(query.status, STATUSES),
    channel: enumParam(query.channel, CHANNELS),
    assigneeId: assigneeParam(query.assigneeId),
    readState: enumParam(query.readState, READ_STATES),
  };
  const offset = safeOffset(query.offset);
  const { locale, t } = await getTranslations();
  const [result, assignees] = await Promise.all([loadInbox(filters, offset), loadAssignees()]);
  const filtered = hasActiveFilters(filters);

  return (
    <main className="customers-page">
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('inbox.eyebrow')}</p>
          <h1>{t('inbox.title')}</h1>
          <p>{t('inbox.intro')}</p>
          {result.kind === 'success' && result.page.unreadTotal > 0 ? (
            <p>
              <span className="unread-badge">
                {translatePlural(locale, 'inbox.unreadCount', result.page.unreadTotal)}
              </span>
            </p>
          ) : null}
        </div>
        <a className="surface-link" href="/inbox/templates">
          {t('inbox.templates')}
        </a>
      </header>

      <form className="list-filters" action="/inbox" method="get" role="search">
        <label className="list-filters-search">
          {t('common.search')}
          <input
            defaultValue={filters.search ?? ''}
            name="search"
            placeholder={t('inbox.searchPlaceholder')}
            type="search"
          />
        </label>
        <label>
          {t('common.status')}
          <select defaultValue={filters.status ?? ''} name="status">
            <option value="">{t('common.all')}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {enumLabel(locale, 'conversationStatus', status)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('inbox.channel')}
          <select defaultValue={filters.channel ?? ''} name="channel">
            <option value="">{t('common.all')}</option>
            {CHANNELS.map((channel) => (
              <option key={channel} value={channel}>
                {enumLabel(locale, 'channel', channel)}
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
        <label>
          {t('inbox.readState')}
          <select defaultValue={filters.readState ?? ''} name="readState">
            <option value="">{t('common.all')}</option>
            <option value="UNREAD">{t('inbox.unread')}</option>
            <option value="READ">{t('inbox.read')}</option>
          </select>
        </label>
        <button type="submit">{t('common.filter')}</button>
        {filtered ? (
          <a className="list-filters-clear" href="/inbox">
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
                {result.page.items.map((conversation) => (
                  <li key={conversation.id}>
                    <div className="list-row-head">
                      <a href={`/inbox/${conversation.id}`}>
                        {conversation.customerName ??
                          conversation.customerPhone ??
                          t('inbox.unknownCustomer')}
                      </a>
                      {conversation.isUnread ? (
                        <span className="unread-badge">{t('inbox.unread')}</span>
                      ) : null}
                      {conversation.unansweredInboundCount > 0 ? (
                        <span className="awaiting-badge">
                          {translatePlural(
                            locale,
                            'inbox.awaitingReply',
                            conversation.unansweredInboundCount,
                          )}
                        </span>
                      ) : null}
                    </div>
                    {conversation.lastMessagePreview ? (
                      <p className="list-row-preview">
                        {conversation.lastMessageDirection === 'OUTBOUND'
                          ? t('inbox.youPrefix')
                          : ''}
                        {conversation.lastMessagePreview}
                      </p>
                    ) : (
                      <p className="list-row-preview">{t('inbox.noMessagesYet')}</p>
                    )}
                    <form action={setConversationReadState}>
                      <input type="hidden" name="conversationId" value={conversation.id} />
                      <input
                        type="hidden"
                        name="state"
                        value={conversation.isUnread ? 'READ' : 'UNREAD'}
                      />
                      <button type="submit">
                        {conversation.isUnread ? t('inbox.markRead') : t('inbox.markUnread')}
                      </button>
                    </form>
                    <div className="list-row-meta">
                      <span>{enumLabel(locale, 'channel', conversation.channel)}</span>
                      <span>{enumLabel(locale, 'conversationStatus', conversation.status)}</span>
                      <span>{enumLabel(locale, 'mode', conversation.mode)}</span>
                      <span>
                        {conversation.assigneeName
                          ? t('common.assignedTo', { name: conversation.assigneeName })
                          : t('common.unassigned')}
                      </span>
                      {conversation.customerPhone && conversation.customerName ? (
                        <span dir="ltr">
                          <bdi>{conversation.customerPhone}</bdi>
                        </span>
                      ) : null}
                      <span>
                        {conversation.lastMessageAt
                          ? formatDateTime(locale, conversation.lastMessageAt)
                          : '—'}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
              <nav className="customer-pagination" aria-label={t('inbox.pagination')}>
                {offset > 0 ? (
                  <a href={listPageHref('/inbox', filters, Math.max(0, offset - PAGE_SIZE))}>
                    {t('common.previous')}
                  </a>
                ) : (
                  <span />
                )}
                {offset + result.page.items.length < result.page.total ? (
                  <a href={listPageHref('/inbox', filters, offset + PAGE_SIZE)}>
                    {t('common.next')}
                  </a>
                ) : (
                  <span />
                )}
              </nav>
            </section>
          ) : (
            <section className="state-panel customer-state">
              <h2>{filtered ? t('inbox.emptyFilteredTitle') : t('inbox.emptyTitle')}</h2>
              <p>{filtered ? t('inbox.emptyFilteredDescription') : t('inbox.emptyDescription')}</p>
            </section>
          )}
        </>
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('inbox.unavailableTitle')}</h2>
          <p>{t(result.detail)}</p>
        </section>
      )}
    </main>
  );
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

async function loadInbox(
  filters: {
    search?: string | undefined;
    status?: string | undefined;
    channel?: string | undefined;
    assigneeId?: string | undefined;
    readState?: string | undefined;
  },
  offset: number,
): Promise<
  | { kind: 'success'; page: ConversationPage }
  | {
      kind: 'error';
      detail: 'common.signInFirst' | 'inbox.error.requestFailed' | 'inbox.error.unavailable';
    }
> {
  const parameters = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (filters.search) parameters.set('search', filters.search);
  if (filters.status) parameters.set('status', filters.status);
  if (filters.channel) parameters.set('channel', filters.channel);
  if (filters.assigneeId) parameters.set('assigneeId', filters.assigneeId);
  if (filters.readState) parameters.set('readState', filters.readState);
  if (offset) parameters.set('offset', String(offset));
  try {
    const response = await apiFetch(`/v1/conversations?${parameters.toString()}`);
    if (!response) return { kind: 'error', detail: 'common.signInFirst' };
    return response.ok
      ? { kind: 'success', page: (await response.json()) as ConversationPage }
      : { kind: 'error', detail: 'inbox.error.requestFailed' };
  } catch {
    return { kind: 'error', detail: 'inbox.error.unavailable' };
  }
}

async function loadAssignees(): Promise<Assignee[]> {
  try {
    const response = await apiFetch('/v1/conversations/assignees');
    // Assignee names need the assign permission; without it the filter
    // still offers All/Unassigned.
    return response?.ok ? ((await response.json()) as Assignee[]) : [];
  } catch {
    return [];
  }
}
