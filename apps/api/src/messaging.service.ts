import {
  CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import { sql, withTenantTransaction } from '@platform/database';
import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ApiDatabaseService } from './api-database.service.js';
import { likePattern, phoneDigits } from './list-query.js';

export type ConversationStatus = 'OPEN' | 'PENDING' | 'CLOSED';
export type ConversationChannel =
  | 'EMAIL'
  | 'WHATSAPP'
  | 'INSTAGRAM'
  | 'MESSENGER'
  | 'WEB_CHAT'
  | 'API';

export interface ConversationListQuery {
  search?: string | undefined;
  status?: ConversationStatus | undefined;
  channel?: ConversationChannel | undefined;
  /** User UUID, or 'unassigned'. */
  assigneeId?: string | undefined;
  /** Per-current-user read filter. */
  readState?: 'READ' | 'UNREAD' | undefined;
  limit: number;
  offset: number;
}

export interface ConversationReadState {
  explicitlyUnread: boolean;
  lastReadAt: Date | string | null;
}

/**
 * Per-user unread derivation, mirrored exactly by the list/read-state SQL
 * below and documented in migration 0050. Backfill semantics: with no
 * read-state row (the user never opened the conversation, including every
 * conversation that predates 0050) it is unread only when the newest
 * inbound message is strictly after the newest outbound one; last word
 * outbound or no messages means read. With a row, an explicit mark-unread
 * wins until mark-read clears it, otherwise any inbound message newer
 * than last_read_at makes it unread again.
 */
export function deriveConversationUnread(input: {
  lastInboundAt: Date | string | null;
  lastOutboundAt: Date | string | null;
  readState: ConversationReadState | null;
}): boolean {
  const lastInboundAt = input.lastInboundAt ? new Date(input.lastInboundAt).getTime() : null;
  if (input.readState?.explicitlyUnread) return true;
  if (input.readState?.lastReadAt) {
    return lastInboundAt !== null && lastInboundAt > new Date(input.readState.lastReadAt).getTime();
  }
  if (lastInboundAt === null) return false;
  const lastOutboundAt = input.lastOutboundAt ? new Date(input.lastOutboundAt).getTime() : null;
  return lastOutboundAt === null || lastInboundAt > lastOutboundAt;
}

/**
 * Consent/suppression gate for every outbound reply, whoever proposes it
 * (human, automation, campaign/recovery dispatch, or the AI message.send
 * tool). An explicit opt-out, an unexpired communication suppression, or an
 * active campaign suppression on the conversation channel blocks the send
 * inside the canonical command transaction. UNKNOWN consent does not block
 * a conversational reply; marketing eligibility stays stricter in campaigns.
 */
export function messageConsentBlocked(input: {
  consentStatus: string | null;
  suppressedUntil: Date | string | null;
  campaignSuppressed: boolean;
  now?: Date;
}): boolean {
  if (input.consentStatus === 'OPTED_OUT') return true;
  if (input.campaignSuppressed) return true;
  if (input.suppressedUntil && new Date(input.suppressedUntil) > (input.now ?? new Date()))
    return true;
  return false;
}

@Injectable()
export class MessagingService {
  public constructor(
    private readonly database: ApiDatabaseService,
    private readonly commands: CommandExecutor,
  ) {}

  /**
   * Inbox list rows joined through canonical ownership: CRM owns the
   * customer name/phone, Messaging owns the conversation/messages, Identity
   * owns the assignee name. Tenant isolation is RLS (withTenantTransaction)
   * plus tenant-qualified joins. One count query + one page query; the
   * lateral lookups run only for the returned page (limit <= 100).
   *
   * `unansweredInboundCount` counts inbound messages since the last
   * outbound one ("awaiting reply", shared by the whole team).
   * `isUnread`/`lastReadAt` are per current user (migration 0050,
   * deriveConversationUnread); `unreadTotal` counts the current user's
   * unread conversations across the whole inbox, ignoring list filters,
   * for the inbox badge.
   */
  public async listConversations(context: TenantRequestContext, query: ConversationListQuery) {
    const pattern = query.search ? likePattern(query.search) : null;
    const digits = query.search ? (phoneDigits(query.search) ?? null) : null;
    const status = query.status ?? null;
    const channel = query.channel ?? null;
    const assigneeId =
      query.assigneeId && query.assigneeId !== 'unassigned' ? query.assigneeId : null;
    const unassignedOnly = query.assigneeId === 'unassigned';
    const readState = query.readState ?? null;
    const actorId = context.actorId;
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      // SQL mirror of deriveConversationUnread; aliases read_state and
      // timeline must be joined wherever this fragment is used.
      const isUnread = sql`(case
          when read_state.explicitly_unread then true
          when read_state.last_read_at is not null
            then coalesce(timeline.last_inbound_at > read_state.last_read_at, false)
          else coalesce(
            timeline.last_inbound_at >
              coalesce(timeline.last_outbound_at, '-infinity'::timestamptz),
            false
          )
        end)`;
      const readStateJoins = sql`
        left join messaging.conversation_read_states as read_state
          on read_state.tenant_id = conversation.tenant_id
          and read_state.conversation_id = conversation.id
          and read_state.user_id = ${actorId}::uuid
        left join lateral (
          select
            max(message.sent_at) filter (where message.direction = 'INBOUND')
              as last_inbound_at,
            max(message.sent_at) filter (where message.direction = 'OUTBOUND')
              as last_outbound_at
          from messaging.messages as message
          where message.tenant_id = conversation.tenant_id
            and message.conversation_id = conversation.id
        ) as timeline on true`;
      const where = sql`
        where (${status}::text is null or conversation.status = ${status})
          and (${channel}::text is null or conversation.channel = ${channel})
          and (${assigneeId}::uuid is null or conversation.assigned_to = ${assigneeId}::uuid)
          and (not ${unassignedOnly} or conversation.assigned_to is null)`;
      const searchClause = pattern
        ? sql`and (
            coalesce(customer.display_name, '') ilike ${pattern} escape '\\'
            or coalesce(customer.first_name, '') ilike ${pattern} escape '\\'
            or coalesce(customer.last_name, '') ilike ${pattern} escape '\\'
            or coalesce(customer.company_name, '') ilike ${pattern} escape '\\'
            or exists (
              select 1 from crm.contact_points as contact
              where contact.tenant_id = conversation.tenant_id
                and contact.customer_id = conversation.customer_id
                and contact.status = 'ACTIVE'
                and (
                  contact.normalized_value ilike ${pattern} escape '\\'
                  or contact.value_original ilike ${pattern} escape '\\'
                  or (
                    ${digits}::text is not null
                    and regexp_replace(contact.normalized_value, '[^0-9]', '', 'g')
                      like '%' || ${digits} || '%'
                  )
                )
            )
            or exists (
              select 1 from messaging.messages as searched
              where searched.tenant_id = conversation.tenant_id
                and searched.conversation_id = conversation.id
                and searched.body ilike ${pattern} escape '\\'
            )
          )`
        : sql``;
      // Queue item 21: the count query only joins what its filters
      // actually reference. Previously every inbox load paid a lateral
      // message-timeline aggregate per conversation (readStateJoins)
      // plus a customer join just to count rows, even with no search
      // and no read-state filter. The page query below still joins
      // everything because it renders unread state per row.
      const readStateClause = readState ? sql`and ${isUnread} = (${readState} = 'UNREAD')` : sql``;
      const counted = await sql<{ total: number }>`
        select count(*)::integer as total
        from messaging.conversations as conversation
        ${
          pattern
            ? sql`left join crm.customers as customer
                on customer.tenant_id = conversation.tenant_id
                and customer.id = conversation.customer_id`
            : sql``
        }
        ${readState ? readStateJoins : sql``}
        ${where}
        ${searchClause}
        ${readStateClause}`.execute(transaction);
      const unreadCounted = await sql<{ total: number }>`
        select count(*)::integer as total
        from messaging.conversations as conversation
        ${readStateJoins}
        where ${isUnread}`.execute(transaction);
      const response = await sql<{
        id: string;
        channel: string;
        status: string;
        mode: string;
        last_message_at: Date | null;
        customer_id: string | null;
        customer_name: string | null;
        customer_phone: string | null;
        assigned_to: string | null;
        assignee_name: string | null;
        last_message_preview: string | null;
        last_message_direction: string | null;
        unanswered_inbound_count: number;
        is_unread: boolean;
        last_read_at: Date | null;
      }>`select conversation.id, conversation.channel, conversation.status, conversation.mode,
          conversation.last_message_at, conversation.customer_id, conversation.assigned_to,
          coalesce(
            nullif(trim(customer.display_name), ''),
            nullif(trim(concat_ws(' ', customer.first_name, customer.last_name)), ''),
            customer.company_name
          ) as customer_name,
          phone.normalized_value as customer_phone,
          coalesce(
            nullif(trim(concat_ws(' ', assignee.first_name, assignee.last_name)), ''),
            assignee.email
          ) as assignee_name,
          last_message.preview as last_message_preview,
          last_message.direction as last_message_direction,
          coalesce(unanswered.count, 0)::integer as unanswered_inbound_count,
          ${isUnread} as is_unread,
          read_state.last_read_at as last_read_at
        from messaging.conversations as conversation
        left join crm.customers as customer
          on customer.tenant_id = conversation.tenant_id
          and customer.id = conversation.customer_id
        left join identity.users as assignee on assignee.id = conversation.assigned_to
        left join lateral (
          select contact.normalized_value
          from crm.contact_points as contact
          where contact.tenant_id = conversation.tenant_id
            and contact.customer_id = conversation.customer_id
            and contact.status = 'ACTIVE'
            and contact.channel in ('PHONE', 'WHATSAPP')
          order by contact.is_primary desc, contact.channel, contact.id
          limit 1
        ) as phone on true
        left join lateral (
          select left(message.body, 160) as preview, message.direction
          from messaging.messages as message
          where message.tenant_id = conversation.tenant_id
            and message.conversation_id = conversation.id
          order by message.sent_at desc, message.id desc
          limit 1
        ) as last_message on true
        left join lateral (
          select count(*) as count
          from messaging.messages as inbound
          where inbound.tenant_id = conversation.tenant_id
            and inbound.conversation_id = conversation.id
            and inbound.direction = 'INBOUND'
            and inbound.sent_at > coalesce((
              select max(outbound.sent_at)
              from messaging.messages as outbound
              where outbound.tenant_id = conversation.tenant_id
                and outbound.conversation_id = conversation.id
                and outbound.direction = 'OUTBOUND'
            ), '-infinity'::timestamptz)
        ) as unanswered on true
        ${readStateJoins}
        ${where}
        ${searchClause}
        ${readStateClause}
        order by conversation.last_message_at desc nulls last, conversation.id desc
        limit ${query.limit} offset ${query.offset}`.execute(transaction);
      return {
        items: response.rows.map((row) => ({
          id: row.id,
          channel: row.channel,
          status: row.status,
          mode: row.mode,
          lastMessageAt: row.last_message_at,
          customerId: row.customer_id,
          customerName: row.customer_name,
          customerPhone: row.customer_phone,
          assignedTo: row.assigned_to,
          assigneeName: row.assignee_name,
          lastMessagePreview: row.last_message_preview,
          lastMessageDirection: row.last_message_direction,
          unansweredInboundCount: row.unanswered_inbound_count,
          isUnread: row.is_unread,
          lastReadAt: row.last_read_at,
        })),
        total: counted.rows[0]?.total ?? 0,
        unreadTotal: unreadCounted.rows[0]?.total ?? 0,
        limit: query.limit,
        offset: query.offset,
      };
    });
  }

  public async listTemplates(context: TenantRequestContext) {
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const response = await sql<{
        id: string;
        name: string;
        locale: 'en' | 'ar';
        channel: string | null;
        body: string;
        status: string;
      }>`select id, name, locale, channel, body, status from messaging.templates
        where status = 'ACTIVE' order by locale, name, id limit 200`.execute(transaction);
      return response.rows.map((template) => ({
        id: template.id,
        name: template.name,
        locale: template.locale,
        channel: template.channel,
        body: template.body,
        status: template.status,
      }));
    });
  }

  public async createTemplate(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { name: string; locale: 'en' | 'ar'; channel: string | undefined; body: string },
  ): Promise<CommandResult<{ templateId: string }>> {
    const templateId = randomUUID();
    return this.commands.execute(
      {
        action: 'messaging.template.create',
        permission: 'messaging.templates.manage',
        risk: 'MEDIUM',
        resource: () => ({ type: 'messaging.template', id: templateId }),
        resourceIdentity: 'generated',
        event: { type: 'messaging.template.created', data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const inserted = await sql<{ id: string }>`insert into messaging.templates (
            id, tenant_id, name, locale, channel, body, created_by
          ) values (
            ${templateId}::uuid, ${context.tenantId}::uuid, ${input.name}, ${input.locale},
            ${input.channel ?? null}, ${input.body}, ${context.actorId}::uuid
          ) returning id`.execute(transaction);
          if (!inserted.rows[0]) throw new Error('Message template could not be created');
          return { templateId };
        },
      },
      { context, input, idempotencyKey },
    );
  }

  public async messages(context: TenantRequestContext, conversationId: string) {
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const response = await sql<{
        id: string;
        direction: string;
        sender_type: string;
        body: string;
        sent_at: Date;
        delivery_status: string | null;
        attachments: Array<{ fileName: string; mediaType: string; byteSize: number }>;
      }>`select message.id, message.direction, message.sender_type, message.body,
          message.sent_at, message.delivery_status,
          coalesce((select jsonb_agg(jsonb_build_object(
            'fileName', attachment.file_name,
            'mediaType', attachment.media_type,
            'byteSize', attachment.byte_size
          ) order by attachment.id)
          from messaging.message_attachments as attachment
          where attachment.message_id = message.id), '[]'::jsonb) as attachments
        from messaging.messages as message
        where message.conversation_id = ${conversationId}::uuid
        order by message.sent_at asc, message.id asc limit 500`.execute(transaction);
      return response.rows.map((row) => ({
        id: row.id,
        direction: row.direction,
        senderType: row.sender_type,
        body: row.body,
        sentAt: row.sent_at,
        deliveryStatus: row.delivery_status,
        attachments: row.attachments,
      }));
    });
  }

  /**
   * The current user's read state for one conversation, or null when the
   * conversation does not exist in this tenant. Derivation matches
   * deriveConversationUnread / migration 0050 backfill semantics.
   */
  public async getReadState(context: TenantRequestContext, conversationId: string) {
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const response = await sql<{
        is_unread: boolean;
        last_read_at: Date | null;
        explicitly_unread: boolean;
      }>`select
          (case
            when read_state.explicitly_unread then true
            when read_state.last_read_at is not null
              then coalesce(timeline.last_inbound_at > read_state.last_read_at, false)
            else coalesce(
              timeline.last_inbound_at >
                coalesce(timeline.last_outbound_at, '-infinity'::timestamptz),
              false
            )
          end) as is_unread,
          read_state.last_read_at as last_read_at,
          coalesce(read_state.explicitly_unread, false) as explicitly_unread
        from messaging.conversations as conversation
        left join messaging.conversation_read_states as read_state
          on read_state.tenant_id = conversation.tenant_id
          and read_state.conversation_id = conversation.id
          and read_state.user_id = ${context.actorId}::uuid
        left join lateral (
          select
            max(message.sent_at) filter (where message.direction = 'INBOUND')
              as last_inbound_at,
            max(message.sent_at) filter (where message.direction = 'OUTBOUND')
              as last_outbound_at
          from messaging.messages as message
          where message.tenant_id = conversation.tenant_id
            and message.conversation_id = conversation.id
        ) as timeline on true
        where conversation.id = ${conversationId}::uuid`.execute(transaction);
      const row = response.rows[0];
      if (!row) return null;
      return {
        conversationId,
        isUnread: row.is_unread,
        lastReadAt: row.last_read_at,
        explicitlyUnread: row.explicitly_unread,
      };
    });
  }

  /**
   * Mark-read / mark-unread as canonical commands. The actor is the only
   * user whose state can change: user_id is bound to context.actorId and
   * the input carries no user id, so there is no way to address another
   * member's row. Reuses messaging.conversations.read (see migration
   * 0050): anyone who may view the inbox may manage their own read state.
   */
  public async setReadState(
    context: TenantRequestContext,
    idempotencyKey: string,
    conversationId: string,
    state: 'READ' | 'UNREAD',
  ): Promise<
    CommandResult<{
      conversationId: string;
      state: string;
      isUnread: boolean;
      lastReadAt: string | null;
    }>
  > {
    const actorId = context.actorId;
    if (!actorId) throw new BadRequestException('A user actor is required to set read state');
    const action =
      state === 'READ' ? 'messaging.conversation.mark_read' : 'messaging.conversation.mark_unread';
    const eventType =
      state === 'READ'
        ? 'messaging.conversation.marked_read'
        : 'messaging.conversation.marked_unread';
    return this.commands.execute(
      {
        action,
        permission: 'messaging.conversations.read',
        risk: 'LOW',
        resource: () => ({ type: 'messaging.conversation', id: conversationId }),
        event: { type: eventType, data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          // Mark-read reads through the newest message even if a provider
          // timestamp is slightly ahead of the database clock; mark-unread
          // keeps last_read_at so derivation resumes from it once cleared.
          const upserted =
            state === 'READ'
              ? await sql<{ last_read_at: Date | null }>`
                  insert into messaging.conversation_read_states (
                    tenant_id, conversation_id, user_id, last_read_at, explicitly_unread
                  ) select ${context.tenantId}::uuid, conversation.id, ${actorId}::uuid,
                    greatest(now(), coalesce((
                      select max(message.sent_at) from messaging.messages as message
                      where message.tenant_id = conversation.tenant_id
                        and message.conversation_id = conversation.id
                    ), now())), false
                  from messaging.conversations as conversation
                  where conversation.id = ${conversationId}::uuid
                  on conflict (tenant_id, conversation_id, user_id) do update
                    set last_read_at = excluded.last_read_at, explicitly_unread = false
                  returning last_read_at`.execute(transaction)
              : await sql<{ last_read_at: Date | null }>`
                  insert into messaging.conversation_read_states (
                    tenant_id, conversation_id, user_id, last_read_at, explicitly_unread
                  ) select ${context.tenantId}::uuid, conversation.id, ${actorId}::uuid,
                    null, true
                  from messaging.conversations as conversation
                  where conversation.id = ${conversationId}::uuid
                  on conflict (tenant_id, conversation_id, user_id) do update
                    set explicitly_unread = true
                  returning last_read_at`.execute(transaction);
          const row = upserted.rows[0];
          if (!row) throw new Error('Conversation not found');
          return {
            conversationId,
            state,
            isUnread: state === 'UNREAD',
            lastReadAt: row.last_read_at ? new Date(row.last_read_at).toISOString() : null,
          };
        },
      },
      { context, input: { conversationId, state }, idempotencyKey },
    );
  }

  public async listAssignees(context: TenantRequestContext) {
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const response = await sql<{
        id: string;
        email: string | null;
        first_name: string | null;
        last_name: string | null;
      }>`select user_record.id, user_record.email, user_record.first_name, user_record.last_name
        from identity.memberships as membership
        join identity.users as user_record on user_record.id = membership.user_id
        where membership.status = 'ACTIVE' and user_record.status = 'ACTIVE'
        order by coalesce(user_record.first_name, ''), coalesce(user_record.last_name, ''), user_record.id
        limit 100`.execute(transaction);
      return response.rows.map((row) => ({
        id: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
      }));
    });
  }

  public async assign(
    context: TenantRequestContext,
    idempotencyKey: string,
    conversationId: string,
    assigneeId: string,
    approvalId?: string,
  ): Promise<CommandResult<{ conversationId: string; assigneeId: string }>> {
    return this.commands.execute(
      {
        action: 'messaging.conversation.assign',
        permission: 'messaging.conversations.assign',
        risk: 'LOW',
        resource: () => ({ type: 'messaging.conversation', id: conversationId }),
        event: { type: 'messaging.conversation.assigned', data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const updated = await sql<{
            id: string;
          }>`update messaging.conversations set assigned_to = ${assigneeId}::uuid
          where id = ${conversationId}::uuid
            and exists (
              select 1 from identity.memberships
              where user_id = ${assigneeId}::uuid and status = 'ACTIVE'
            )
          returning id`.execute(transaction);
          if (!updated.rows[0])
            throw new Error('Conversation or active tenant assignee was not found');
          return { conversationId, assigneeId };
        },
      },
      {
        context,
        input: { conversationId, assigneeId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async setStatus(
    context: TenantRequestContext,
    idempotencyKey: string,
    conversationId: string,
    status: 'OPEN' | 'CLOSED',
  ): Promise<CommandResult<{ conversationId: string; status: string }>> {
    const action =
      status === 'CLOSED' ? 'messaging.conversation.close' : 'messaging.conversation.reopen';
    const eventType =
      status === 'CLOSED' ? 'messaging.conversation.closed' : 'messaging.conversation.reopened';
    return this.commands.execute(
      {
        action,
        permission: 'messaging.conversations.close',
        risk: 'MEDIUM',
        resource: () => ({ type: 'messaging.conversation', id: conversationId }),
        event: { type: eventType, data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const updated = await sql<{
            id: string;
          }>`update messaging.conversations set status = ${status}
          where id = ${conversationId}::uuid returning id`.execute(transaction);
          if (!updated.rows[0]) throw new Error('Conversation not found');
          return { conversationId, status };
        },
      },
      { context, input: { conversationId, status }, idempotencyKey },
    );
  }

  public async handover(
    context: TenantRequestContext,
    idempotencyKey: string,
    conversationId: string,
    mode: 'AI' | 'COPILOT' | 'HUMAN' | 'PAUSED',
  ): Promise<CommandResult<{ conversationId: string; mode: string }>> {
    return this.commands.execute(
      {
        action: 'messaging.conversation.handover',
        permission: 'messaging.conversations.handover',
        risk: 'MEDIUM',
        resource: () => ({ type: 'messaging.conversation', id: conversationId }),
        event: { type: 'messaging.conversation.handed_over', data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const updated = await sql<{
            id: string;
          }>`update messaging.conversations set mode = ${mode}
          where id = ${conversationId}::uuid returning id`.execute(transaction);
          if (!updated.rows[0]) throw new Error('Conversation not found');
          return { conversationId, mode };
        },
      },
      { context, input: { conversationId, mode }, idempotencyKey },
    );
  }

  public async send(
    context: TenantRequestContext,
    idempotencyKey: string,
    conversationId: string,
    body: string,
    attachments: Array<{
      storageKey: string;
      mediaType: string;
      contentType: string;
      fileName: string;
      byteSize: number;
    }> = [],
  ): Promise<CommandResult<{ messageId: string; conversationId: string }>> {
    const messageId = randomUUID();
    return this.commands.execute(
      {
        action: 'messaging.conversation.reply',
        permission: 'messaging.conversations.reply',
        risk: 'MEDIUM',
        resource: () => ({ type: 'messaging.message', id: messageId }),
        resourceIdentity: 'generated',
        event: { type: 'messaging.message.dispatch_requested', data: (_input, result) => result },
        audit: { afterState: (_input, result) => result },
        execute: async (transaction) => {
          const consent = await sql<{
            consent_status: string | null;
            suppressed_until: Date | null;
            campaign_suppressed: boolean;
          }>`select preference.status as consent_status, preference.suppressed_until,
               exists (
                 select 1 from campaigns.suppressions suppression
                 where suppression.tenant_id = conversation.tenant_id
                   and suppression.customer_id = conversation.customer_id
                   and suppression.channel = conversation.channel
                   and suppression.lifted_at is null
                   and (suppression.expires_at is null or suppression.expires_at > now())
               ) as campaign_suppressed
             from messaging.conversations conversation
             left join crm.communication_preferences preference
               on preference.tenant_id = conversation.tenant_id
               and preference.customer_id = conversation.customer_id
               and preference.channel = conversation.channel
             where conversation.id = ${conversationId}::uuid
               and conversation.customer_id is not null`.execute(transaction);
          const consentRow = consent.rows[0];
          if (
            consentRow &&
            messageConsentBlocked({
              consentStatus: consentRow.consent_status,
              suppressedUntil: consentRow.suppressed_until,
              campaignSuppressed: consentRow.campaign_suppressed,
            })
          )
            throw new BadRequestException(
              'Customer has opted out or is suppressed on this channel; message was not sent',
            );
          const inserted = await sql<{ id: string }>`insert into messaging.messages (
            id, tenant_id, connection_id, conversation_id, direction, sender_type, body, delivery_status,
            next_delivery_attempt_at
          ) select ${messageId}::uuid, tenant_id, connection_id, id, 'OUTBOUND', 'USER', ${body},
            'PENDING', now() from messaging.conversations where id = ${conversationId}::uuid
              and connection_id is not null
              and provider_conversation_id is not null
          returning id`.execute(transaction);
          if (!inserted.rows[0])
            throw new Error('Conversation has no dispatchable provider connection');
          for (const attachment of attachments) {
            const claimed = await sql<{ id: string }>`update messaging.media_uploads
              set message_id = ${messageId}::uuid
              where tenant_id = ${context.tenantId}::uuid
                and storage_key = ${attachment.storageKey}
                and media_type = ${attachment.mediaType}
                and content_type = ${attachment.contentType}
                and file_name = ${attachment.fileName}
                and byte_size = ${attachment.byteSize}
                and message_id is null and expires_at > now()
              returning id`.execute(transaction);
            if (!claimed.rows[0])
              throw new BadRequestException('Attachment is unavailable for this tenant');
            await sql`insert into messaging.message_attachments (
              tenant_id, message_id, storage_key, media_type, content_type, file_name, byte_size
            ) values (
              ${context.tenantId}::uuid, ${messageId}::uuid, ${attachment.storageKey},
              ${attachment.mediaType}, ${attachment.contentType}, ${attachment.fileName}, ${attachment.byteSize}
            )`.execute(transaction);
          }
          return { messageId, conversationId };
        },
      },
      { context, input: { conversationId, body, attachments }, idempotencyKey },
    );
  }
}
