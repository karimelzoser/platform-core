import { randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { enumLabel } from '../../i18n/enums';
import { formatDateTime, type Locale } from '../../i18n/locale';
import { translate } from '../../i18n/messages';
import { getTranslations } from '../../i18n/server';
import { assignConversation, handoverConversation, updateConversationStatus } from './actions';
import { MessageComposeForm, type MessageTemplate } from './message-compose-form';

export const dynamic = 'force-dynamic';

interface Message {
  id: string;
  direction: string;
  senderType: string;
  body: string;
  sentAt: string;
  deliveryStatus: string | null;
  attachments: Array<{ fileName: string; mediaType: string; byteSize: number }>;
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

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ conversationId: string }>;
}) {
  const { locale, t } = await getTranslations();
  const { conversationId } = await params;
  const [result, assignees, access, templates] = await Promise.all([
    loadMessages(locale, conversationId),
    loadAssignees(locale),
    loadAccess(),
    loadTemplates(),
  ]);
  // Opening the thread marks it read for the signed-in user, no extra
  // click. Only when it is actually unread, so refreshes do not write
  // audit/outbox rows; mark-unread lives on the inbox list for the same
  // reason (here it would be undone by this very render).
  if (result.kind === 'success') await markReadIfUnread(conversationId);
  const permissions =
    access.kind === 'success' ? new Set(access.access.permissions) : new Set<string>();
  return (
    <main className="customers-page">
      <a className="back-link" href="/inbox">
        {t('conversation.back')}
      </a>
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('inbox.eyebrow')}</p>
          <h1>{t('conversation.title')}</h1>
          <p>{t('conversation.intro')}</p>
        </div>
      </header>
      {permissions.has('messaging.conversations.handover') ? (
        <form action={handoverConversation} className="customer-form">
          <input type="hidden" name="conversationId" value={conversationId} />
          <label>
            {t('conversation.mode')}
            <select name="mode" defaultValue="HUMAN">
              {['HUMAN', 'COPILOT', 'AI', 'PAUSED'].map((mode) => (
                <option key={mode} value={mode}>
                  {enumLabel(locale, 'mode', mode)}
                </option>
              ))}
            </select>
          </label>
          <button className="action" type="submit">
            {t('conversation.updateHandover')}
          </button>
        </form>
      ) : (
        <p className="muted">{t('conversation.handoverPermission')}</p>
      )}
      {permissions.has('messaging.conversations.assign') && assignees.kind === 'success' ? (
        <form action={assignConversation} className="customer-form">
          <input type="hidden" name="conversationId" value={conversationId} />
          <label>
            {t('conversation.assignToMember')}
            <select name="assigneeId" defaultValue="">
              <option disabled value="">
                {t('conversation.chooseMember')}
              </option>
              {assignees.items.map((assignee) => (
                <option key={assignee.id} value={assignee.id}>
                  {assigneeName(assignee)}
                </option>
              ))}
            </select>
          </label>
          <button className="action" type="submit" disabled={!assignees.items.length}>
            {t('conversation.assign')}
          </button>
        </form>
      ) : (
        <p className="muted">
          {t('conversation.assignmentUnavailable', {
            detail:
              permissions.has('messaging.conversations.assign') && assignees.kind === 'error'
                ? assignees.detail
                : t('conversation.assignmentPermission'),
          })}
        </p>
      )}
      {permissions.has('messaging.conversations.close') ? (
        <form action={updateConversationStatus} className="customer-form">
          <input type="hidden" name="conversationId" value={conversationId} />
          <label>
            {t('conversation.status')}
            <select name="status" defaultValue="OPEN">
              {['OPEN', 'CLOSED'].map((status) => (
                <option key={status} value={status}>
                  {enumLabel(locale, 'conversationStatus', status)}
                </option>
              ))}
            </select>
          </label>
          <button className="action" type="submit">
            {t('conversation.updateStatus')}
          </button>
        </form>
      ) : (
        <p className="muted">{t('conversation.closePermission')}</p>
      )}
      {permissions.has('messaging.conversations.reply') && result.kind === 'success' ? (
        <MessageComposeForm
          conversationId={conversationId}
          templates={templates.kind === 'success' ? templates.items : []}
        />
      ) : (
        <p className="muted">{t('conversation.replyPermission')}</p>
      )}
      {result.kind === 'success' ? (
        result.items.length ? (
          <section className="customer-card customer-card-wide">
            <ul className="detail-list">
              {result.items.map((message) => (
                <li key={message.id}>
                  <strong>
                    {enumLabel(locale, 'messageDirection', message.direction)} ·{' '}
                    {enumLabel(locale, 'senderType', message.senderType)}
                  </strong>
                  <span>{message.body}</span>
                  {message.attachments.length ? (
                    <span>
                      {message.attachments.map((attachment) => attachment.fileName).join(', ')}
                    </span>
                  ) : null}
                  <small>
                    {formatDateTime(locale, message.sentAt)}
                    {message.direction === 'OUTBOUND' && message.deliveryStatus
                      ? ` · ${enumLabel(locale, 'deliveryStatus', message.deliveryStatus)}`
                      : ''}
                  </small>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="muted">{t('conversation.noMessages')}</p>
        )
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('conversation.unavailable')}</h2>
          <p>{result.detail}</p>
        </section>
      )}
    </main>
  );
}

async function markReadIfUnread(conversationId: string): Promise<void> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return;
  try {
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId };
    const stateResponse = await fetch(
      new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/read-state`, baseUrl),
      { headers },
    );
    if (!stateResponse.ok) return;
    const state = (await stateResponse.json()) as { isUnread?: boolean };
    if (!state.isUnread) return;
    await fetch(
      new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/read-state`, baseUrl),
      {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ state: 'READ' }),
      },
    );
  } catch {
    // Read state is best-effort on open; the thread itself already loaded
    // and the next open retries.
  }
}

function assigneeName(assignee: Assignee): string {
  const fullName = [assignee.firstName, assignee.lastName].filter(Boolean).join(' ');
  return fullName || assignee.email || assignee.id;
}

async function loadMessages(
  locale: Locale,
  conversationId: string,
): Promise<{ kind: 'success'; items: Message[] } | { kind: 'error'; detail: string }> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { kind: 'error', detail: translate(locale, 'conversation.error.signIn') };
  try {
    const response = await fetch(
      new URL(`/v1/conversations/${encodeURIComponent(conversationId)}/messages`, baseUrl),
      { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId } },
    );
    return response.ok
      ? { kind: 'success', items: (await response.json()) as Message[] }
      : { kind: 'error', detail: translate(locale, 'conversation.error.loadFailed') };
  } catch {
    return { kind: 'error', detail: translate(locale, 'conversation.error.unavailable') };
  }
}

async function loadAssignees(
  locale: Locale,
): Promise<{ kind: 'success'; items: Assignee[] } | { kind: 'error'; detail: string }> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { kind: 'error', detail: translate(locale, 'conversation.error.signIn') };
  try {
    const response = await fetch(new URL('/v1/conversations/assignees', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', items: (await response.json()) as Assignee[] }
      : { kind: 'error', detail: translate(locale, 'conversation.error.assignNotAllowed') };
  } catch {
    return { kind: 'error', detail: translate(locale, 'conversation.error.assignUnavailable') };
  }
}

async function loadTemplates(): Promise<
  { kind: 'success'; items: MessageTemplate[] } | { kind: 'error' }
> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl) return { kind: 'error' };
  try {
    const response = await fetch(new URL('/v1/conversations/templates', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    return response.ok
      ? { kind: 'success', items: (await response.json()) as MessageTemplate[] }
      : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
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
