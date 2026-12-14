import {
  ConnectorRegistry,
  parseCommerceSyncCommand,
  parseInboundMessagingWebhook,
  parseMessagingDeliveryReceipt,
  parsePaymentStatusEvent,
  parseShippingTrackingEvent,
  parseVerifiedConsentWebhook,
  type MessagingConnector,
  type Connector,
  type WebhookEnvelope,
} from '@platform/connectors';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';

const maximumWebhookAttempts = 8;

interface ClaimedWebhookDelivery {
  id: string;
  tenant_id: string;
  connection_id: string;
  provider_delivery_id: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  attempts: number;
  received_at: Date;
}

/**
 * Converts a connector-normalized inbound message into tenant-scoped inbox
 * data. It intentionally accepts only the canonical connector payload: all
 * other delivery types remain in the raw ledger for their owning module.
 */
export class MessagingWebhookProcessor {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly connectors: ConnectorRegistry,
    private readonly workerId: string,
  ) {}

  public async processBatch(batchSize = 25): Promise<number> {
    const claimed = await sql<ClaimedWebhookDelivery>`
      select * from integrations.claim_webhook_deliveries(${this.workerId}, ${batchSize}, 60)
    `.execute(this.database);

    for (const delivery of claimed.rows) {
      try {
        await this.processDelivery(delivery);
      } catch (error) {
        await this.recordFailure(delivery, error);
      }
    }
    return claimed.rows.length;
  }

  private async processDelivery(delivery: ClaimedWebhookDelivery): Promise<void> {
    const connectorKey = await this.resolveConnectorKey(delivery);
    const connector = this.connectors.get(connectorKey);
    const headers = new Headers(Object.entries(delivery.headers));
    // Fan-out deliveries (one row per event, same raw payload) select the
    // envelope this row was created for; a missing match fails the attempt
    // rather than persisting the wrong event.
    let envelope: WebhookEnvelope;
    if (connector.normalizeWebhooks) {
      const envelopes = await connector.normalizeWebhooks({ headers, body: delivery.payload });
      const matched = envelopes.find(
        (candidate) => candidate.deliveryId === delivery.provider_delivery_id,
      );
      if (!matched) throw new Error('Fan-out webhook event was not found in delivery payload');
      envelope = matched;
    } else {
      envelope = await connector.normalizeWebhook({ headers, body: delivery.payload });
    }
    const inbound = parseInboundMessagingWebhook(envelope, messagingChannels(connector));
    if (inbound) return this.persistInbound(delivery, connectorKey, envelope, inbound);
    const receipt = parseMessagingDeliveryReceipt(envelope);
    if (receipt) return this.persistDeliveryReceipt(delivery, connectorKey, envelope, receipt);
    const consent = parseVerifiedConsentWebhook(envelope);
    if (consent) return this.persistVerifiedConsent(delivery, connectorKey, envelope, consent);
    const commerceCommand = parseCommerceSyncCommand(envelope);
    if (commerceCommand)
      return this.persistCommerceCommand(delivery, connectorKey, envelope, commerceCommand);
    const trackingEvent = parseShippingTrackingEvent(envelope);
    if (trackingEvent)
      return this.persistTrackingEvent(delivery, connectorKey, envelope, trackingEvent);
    const paymentEvent = parsePaymentStatusEvent(envelope);
    if (paymentEvent)
      return this.persistPaymentEvent(delivery, connectorKey, envelope, paymentEvent);
    await this.reject(delivery, connectorKey, envelope);
  }

  private async persistVerifiedConsent(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    consent: NonNullable<ReturnType<typeof parseVerifiedConsentWebhook>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;
        const customer = await sql<{ id: string }>`select id from crm.customers
          where id = ${consent.customerId}::uuid and status = 'ACTIVE'`.execute(transaction);
        if (!customer.rows[0])
          throw new Error('Active customer was not found for verified consent');

        const occurredAt = consent.occurredAt ?? delivery.received_at.toISOString();
        const evidence = await sql<{ id: string }>`insert into crm.communication_consent_evidence (
          tenant_id, customer_id, channel, webhook_delivery_id, provider_consent_id, occurred_at, metadata
        ) values (
          ${delivery.tenant_id}::uuid, ${consent.customerId}::uuid, ${consent.channel},
          ${delivery.id}::uuid, ${consent.providerConsentId}, ${occurredAt}::timestamptz,
          ${JSON.stringify({ connectorKey })}::jsonb
        ) on conflict (tenant_id, customer_id, channel, provider_consent_id) do nothing returning id`.execute(
          transaction,
        );
        const evidenceId = evidence.rows[0]?.id;
        if (evidenceId) {
          await sql`insert into crm.communication_preferences (
            tenant_id, customer_id, channel, status, source, captured_at, suppressed_until, reason, metadata
          ) values (
            ${delivery.tenant_id}::uuid, ${consent.customerId}::uuid, ${consent.channel},
            'OPTED_IN', 'provider_webhook', ${occurredAt}::timestamptz, null,
            'Verified provider consent event',
            ${JSON.stringify({ evidenceType: 'VERIFIED_PROVIDER_WEBHOOK', webhookDeliveryId: delivery.id })}::jsonb
          ) on conflict (tenant_id, customer_id, channel) do update set
            status = case when crm.communication_preferences.captured_at is null
              or crm.communication_preferences.captured_at <= excluded.captured_at
              then 'OPTED_IN' else crm.communication_preferences.status end,
            source = case when crm.communication_preferences.captured_at is null
              or crm.communication_preferences.captured_at <= excluded.captured_at
              then excluded.source else crm.communication_preferences.source end,
            captured_at = greatest(crm.communication_preferences.captured_at, excluded.captured_at),
            suppressed_until = case when crm.communication_preferences.captured_at is null
              or crm.communication_preferences.captured_at <= excluded.captured_at
              then null else crm.communication_preferences.suppressed_until end,
            reason = case when crm.communication_preferences.captured_at is null
              or crm.communication_preferences.captured_at <= excluded.captured_at
              then excluded.reason else crm.communication_preferences.reason end,
            metadata = case when crm.communication_preferences.captured_at is null
              or crm.communication_preferences.captured_at <= excluded.captured_at
              then excluded.metadata else crm.communication_preferences.metadata end,
            updated_at = now()`.execute(transaction);
        }
        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
        if (!evidenceId) return;
        await sql`insert into platform.audit_log (
          tenant_id, actor_type, action, resource_type, resource_id, request_id, correlation_id, metadata
        ) values (
          ${delivery.tenant_id}::uuid, 'INTEGRATION', 'crm.customer.communication.verified_opt_in',
          'crm.customer', ${consent.customerId}, ${delivery.id}, ${delivery.id},
          ${JSON.stringify({ evidenceId, webhookDeliveryId: delivery.id, channel: consent.channel })}::jsonb
        )`.execute(transaction);
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'crm.customer.communication.opted_in', 'crm-consent-webhook-worker',
          ${delivery.id}, ${delivery.id}, 'INTEGRATION', 'crm.customer', ${consent.customerId},
          ${JSON.stringify({ customerId: consent.customerId, channel: consent.channel, evidenceId })}::jsonb,
          ${`crm:consent:${evidenceId}`}
        )`.execute(transaction);
      },
    );
  }

  /**
   * Records a canonical commerce sync command from a verified provider
   * webhook for the commerce/CRM command path, deduplicated by connection
   * + command dedupe key (redelivery of unchanged data is a no-op).
   */
  private async persistCommerceCommand(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    command: NonNullable<ReturnType<typeof parseCommerceSyncCommand>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'commerce.sync.command_received',
          'commerce-webhook-worker', ${delivery.id}, ${delivery.id}, 'INTEGRATION',
          ${`commerce.${command.command.split('.')[0] ?? 'store'}`}, ${command.externalId},
          ${JSON.stringify({ connectionId: delivery.connection_id, command })}::jsonb,
          ${`commerce-sync:${delivery.connection_id}:${command.dedupeKey}`}
        ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
      },
    );
  }

  /**
   * Applies a canonical carrier tracking event (increment 5) to the
   * shipment matched through this connection's carrier account
   * (provider reference or tracking number, tenant-scoped by RLS).
   * Unmatched events are still recorded as a deduped outbox event for
   * reconciliation; redelivery is an idempotent no-op.
   */
  private async persistTrackingEvent(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    event: NonNullable<ReturnType<typeof parseShippingTrackingEvent>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;
        const occurredAt = event.occurredAt ?? delivery.received_at.toISOString();
        const shipment = await sql<{
          id: string;
          store_id: string;
          status: string;
          last_tracking_at: Date | null;
        }>`
          select shipment.id, shipment.store_id, shipment.status, shipment.last_tracking_at
          from shipping.shipments as shipment
          join shipping.carrier_accounts as account
            on account.tenant_id = shipment.tenant_id
           and account.id = shipment.carrier_account_id
          where account.connection_id = ${delivery.connection_id}::uuid
            and (
              shipment.tracking_number = ${event.trackingNumber}
              or exists (
                select 1 from shipping.provider_references as reference
                where reference.tenant_id = shipment.tenant_id
                  and reference.carrier_account_id = account.id
                  and reference.entity_type = 'SHIPMENT'
                  and reference.canonical_id = shipment.id
                  and reference.external_id = ${event.externalShipmentId ?? ''}
                  and reference.state = 'ACTIVE'
              )
            )
          order by shipment.created_at desc
          limit 1
          for update of shipment`.execute(transaction);
        const matched = shipment.rows[0];
        let applied = false;
        if (matched) {
          const eventType = event.status === 'HANDED_OVER' ? 'PICKED_UP' : event.status;
          const inserted = await sql<{ id: string }>`
            insert into shipping.tracking_events (
              tenant_id, store_id, shipment_id, event_type, normalized_status,
              raw_code, description, location_name, country_code, occurred_at,
              source_type, external_event_id, dedupe_key, data
            ) values (
              ${delivery.tenant_id}::uuid, ${matched.store_id}::uuid, ${matched.id}::uuid,
              ${eventType}, ${event.status}, ${event.rawCode ?? null},
              ${event.description ?? null}, ${event.locationName ?? null},
              ${event.countryCode ?? null}, ${occurredAt}::timestamptz, 'INTEGRATION',
              ${event.externalShipmentId ?? null}, ${event.dedupeKey.slice(0, 300)},
              ${JSON.stringify({ provider: event.provider, trackingNumber: event.trackingNumber })}::jsonb
            )
            on conflict (tenant_id, shipment_id, dedupe_key) do nothing
            returning id`.execute(transaction);
          applied = Boolean(inserted.rows[0]);
          if (applied) {
            const isNewest =
              !matched.last_tracking_at ||
              new Date(occurredAt).getTime() >= matched.last_tracking_at.getTime();
            const terminal = ['DELIVERED', 'RETURNED', 'CANCELLED'].includes(matched.status);
            const advance = isNewest && (!terminal || matched.status === event.status);
            await sql`
              update shipping.shipments
              set status = case when ${advance} then ${event.status} else status end,
                  last_tracking_at = greatest(coalesce(last_tracking_at, ${occurredAt}::timestamptz), ${occurredAt}::timestamptz),
                  delivered_at = case
                    when ${advance} and ${event.status} = 'DELIVERED'
                      then coalesce(delivered_at, ${occurredAt}::timestamptz)
                    else delivered_at end,
                  updated_at = now()
              where id = ${matched.id}::uuid`.execute(transaction);
            await sql`
              insert into shipping.shipment_timeline (
                tenant_id, store_id, shipment_id, event_type, actor_type, data, occurred_at
              ) values (
                ${delivery.tenant_id}::uuid, ${matched.store_id}::uuid, ${matched.id}::uuid,
                'shipping.tracking.recorded', 'INTEGRATION',
                ${JSON.stringify({ status: event.status, trackingNumber: event.trackingNumber })}::jsonb,
                ${occurredAt}::timestamptz
              )`.execute(transaction);
          }
        }
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'shipping.tracking.event_received',
          'carrier-webhook-worker', ${delivery.id}, ${delivery.id}, 'INTEGRATION',
          'shipping.shipment', ${matched?.id ?? event.trackingNumber},
          ${JSON.stringify({
            connectionId: delivery.connection_id,
            event,
            matchedShipmentId: matched?.id ?? null,
            applied,
          })}::jsonb,
          ${`carrier-tracking:${delivery.connection_id}:${event.dedupeKey}`}
        ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
      },
    );
  }

  /**
   * Applies a canonical payment status event (increment 5, hosted
   * checkout only — no card data) to the payment matched through
   * commerce.provider_mappings for this connection. Unmatched events
   * are recorded as a deduped outbox event for reconciliation.
   */
  private async persistPaymentEvent(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    event: NonNullable<ReturnType<typeof parsePaymentStatusEvent>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;
        const occurredAt = event.occurredAt ?? delivery.received_at.toISOString();
        const payment = await sql<{ id: string; store_id: string; order_id: string }>`
          select payment.id, payment.store_id, payment.order_id
          from commerce.payments as payment
          join commerce.provider_mappings as mapping
            on mapping.tenant_id = payment.tenant_id
           and mapping.entity_type = 'PAYMENT'
           and mapping.canonical_id = payment.id
          where mapping.connection_id = ${delivery.connection_id}::uuid
            and mapping.external_id = ${event.externalPaymentId}
            and mapping.state = 'ACTIVE'
          limit 1
          for update of payment`.execute(transaction);
        const matched = payment.rows[0];
        if (matched) {
          await sql`
            update commerce.payments
            set status = ${event.status},
                amount_minor = coalesce(${event.amountMinor ?? null}::bigint, amount_minor),
                currency = coalesce(${event.currency ?? null}, currency),
                processed_at = case
                  when ${event.status} in ('CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED')
                    then coalesce(processed_at, ${occurredAt}::timestamptz)
                  else processed_at end,
                metadata = metadata || ${JSON.stringify({ lastStatusEventAt: occurredAt })}::jsonb,
                updated_at = now()
            where id = ${matched.id}::uuid`.execute(transaction);
          const financialStatus =
            event.status === 'CAPTURED'
              ? 'PAID'
              : event.status === 'REFUNDED'
                ? 'REFUNDED'
                : event.status === 'PARTIALLY_REFUNDED'
                  ? 'PARTIALLY_REFUNDED'
                  : event.status === 'VOIDED'
                    ? 'VOIDED'
                    : event.status === 'AUTHORIZED'
                      ? 'AUTHORIZED'
                      : null;
          if (financialStatus) {
            await sql`
              update commerce.orders
              set financial_status = ${financialStatus}, updated_at = now()
              where id = ${matched.order_id}::uuid
                and financial_status not in ('REFUNDED')
                and (${financialStatus} in ('REFUNDED', 'PARTIALLY_REFUNDED')
                     or financial_status in ('PENDING', 'AUTHORIZED'))`.execute(transaction);
          }
          await sql`
            insert into commerce.order_timeline (
              tenant_id, store_id, order_id, event_type, actor_type, data, occurred_at
            ) values (
              ${delivery.tenant_id}::uuid, ${matched.store_id}::uuid, ${matched.order_id}::uuid,
              'commerce.payment.status_recorded', 'INTEGRATION',
              ${JSON.stringify({ paymentId: matched.id, status: event.status })}::jsonb,
              ${occurredAt}::timestamptz
            )`.execute(transaction);
        }
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'payment.status.event_received',
          'payment-webhook-worker', ${delivery.id}, ${delivery.id}, 'INTEGRATION',
          'commerce.payment', ${matched?.id ?? event.externalPaymentId},
          ${JSON.stringify({
            connectionId: delivery.connection_id,
            event,
            matchedPaymentId: matched?.id ?? null,
          })}::jsonb,
          ${`payment-status:${delivery.connection_id}:${event.dedupeKey}`}
        ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
      },
    );
  }

  private async persistInbound(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    inbound: NonNullable<ReturnType<typeof parseInboundMessagingWebhook>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;

        const sentAt = inbound.sentAt ?? delivery.received_at.toISOString();
        const conversation = await sql<{ id: string }>`insert into messaging.conversations (
          tenant_id, connection_id, customer_id, channel, provider_conversation_id, last_message_at
        ) values (
          ${delivery.tenant_id}::uuid, ${delivery.connection_id}::uuid,
          ${inbound.customerId ?? null}::uuid, ${inbound.channel}, ${inbound.providerConversationId},
          ${sentAt}::timestamptz
        ) on conflict (tenant_id, connection_id, channel, provider_conversation_id)
        do update set
          customer_id = coalesce(messaging.conversations.customer_id, excluded.customer_id),
          last_message_at = greatest(
            coalesce(messaging.conversations.last_message_at, excluded.last_message_at),
            excluded.last_message_at
          ),
          updated_at = now()
        returning id`.execute(transaction);
        const conversationId = conversation.rows[0]?.id;
        if (!conversationId) throw new Error('Inbound conversation was not persisted');

        const message = await sql<{ id: string }>`insert into messaging.messages (
          tenant_id, connection_id, conversation_id, direction, sender_type, body,
          provider_message_id, sent_at, webhook_delivery_id
        ) values (
          ${delivery.tenant_id}::uuid, ${delivery.connection_id}::uuid, ${conversationId}::uuid,
          'INBOUND', 'CUSTOMER', ${inbound.body}, ${inbound.providerMessageId},
          ${sentAt}::timestamptz, ${delivery.id}::uuid
        ) on conflict (tenant_id, connection_id, provider_message_id) do nothing
        returning id`.execute(transaction);

        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );

        const messageId = message.rows[0]?.id;
        if (!messageId) return;
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'messaging.message.received', 'messaging-webhook-worker',
          ${delivery.id}, ${delivery.id}, 'INTEGRATION', 'messaging.message', ${messageId},
          ${JSON.stringify({ conversationId, messageId, webhookDeliveryId: delivery.id })}::jsonb,
          ${`messaging:inbound:${messageId}`}
        )`.execute(transaction);
      },
    );
  }

  private async persistDeliveryReceipt(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
    receipt: NonNullable<ReturnType<typeof parseMessagingDeliveryReceipt>>,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`select id from integrations.webhook_deliveries
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;

        const occurredAt = receipt.occurredAt ?? delivery.received_at.toISOString();
        const updated = await sql<{ id: string; delivery_status: string }>`update messaging.messages
          set delivery_status = case
                when delivery_status = 'READ' then 'READ'
                when ${receipt.status} = 'READ' then 'READ'
                when delivery_status = 'DELIVERED' then 'DELIVERED'
                when ${receipt.status} = 'DELIVERED' then 'DELIVERED'
                when ${receipt.status} = 'SENT' then 'SENT'
                when ${receipt.status} = 'FAILED' then 'FAILED'
                else delivery_status
              end,
              delivered_at = case
                when ${receipt.status} in ('DELIVERED', 'READ')
                  then coalesce(delivered_at, ${occurredAt}::timestamptz)
                else delivered_at
              end,
              last_delivery_error = case
                -- A provider's raw receipt remains in the authenticated delivery
                -- ledger; tenant message state stores only a bounded code.
                when ${receipt.status} = 'FAILED' then 'PROVIDER_DELIVERY_FAILED'
                else last_delivery_error
              end,
              next_delivery_attempt_at = case
                when ${receipt.status} = 'FAILED' then null
                else next_delivery_attempt_at
              end
          where connection_id = ${delivery.connection_id}::uuid
            and provider_message_id = ${receipt.providerMessageId}
          returning id, delivery_status`.execute(transaction);
        await sql`update integrations.webhook_deliveries
          set state = 'PROCESSED', processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = null, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
        const message = updated.rows[0];
        if (!message) return;
        await sql`insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id, actor_type,
          resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenant_id}::uuid, 'messaging.message.delivery_updated', 'messaging-webhook-worker',
          ${delivery.id}, ${delivery.id}, 'INTEGRATION', 'messaging.message', ${message.id},
          ${JSON.stringify({ status: message.delivery_status, providerMessageId: receipt.providerMessageId })}::jsonb,
          ${`messaging:receipt:${delivery.id}`}
        )`.execute(transaction);
      },
    );
  }

  private async resolveConnectorKey(delivery: ClaimedWebhookDelivery): Promise<string> {
    return withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: 'worker:webhook',
        requestId: delivery.id,
      },
      async (transaction) => {
        const connection = await sql<{ connector_key: string }>`select connector_key
          from integrations.connections where id = ${delivery.connection_id}::uuid`.execute(
          transaction,
        );
        const connectorKey = connection.rows[0]?.connector_key;
        if (!connectorKey) throw new Error('Webhook connection was not found for claimed delivery');
        return connectorKey;
      },
    );
  }

  private async reject(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    envelope: WebhookEnvelope,
  ): Promise<void> {
    await this.finishWithoutMessage(
      delivery,
      connectorKey,
      'REJECTED',
      envelope,
      'Unsupported webhook event',
    );
  }

  private async recordFailure(delivery: ClaimedWebhookDelivery, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : 'Unknown webhook processing error';
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: 'worker:webhook',
        requestId: delivery.id,
      },
      async (transaction) => {
        const updated = await sql<{
          state: string;
          attempts: number;
        }>`update integrations.webhook_deliveries
          set state = case when attempts >= ${maximumWebhookAttempts} then 'DEAD_LETTER' else 'FAILED' end,
              last_error = left(${message}, 2000),
              next_attempt_at = now() + make_interval(secs => least(3600, 2 ^ least(attempts, 10))),
              claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}
          returning state, attempts`.execute(transaction);
        const result = updated.rows[0];
        if (result?.state !== 'DEAD_LETTER') return;
        await sql`insert into platform.dead_letters (
          tenant_id, source, event_type, source_event_id, payload, error_code, error_message, attempts
        ) values (
          ${delivery.tenant_id}::uuid, 'messaging-webhook-worker', 'integrations.webhook.received',
          ${delivery.id}, ${JSON.stringify(delivery.payload)}::jsonb, 'WEBHOOK_PROCESSING_MAX_ATTEMPTS',
          left(${message}, 2000), ${result.attempts}
        )`.execute(transaction);
      },
    );
  }

  private async finishWithoutMessage(
    delivery: ClaimedWebhookDelivery,
    connectorKey: string,
    state: 'REJECTED',
    envelope: WebhookEnvelope,
    error: string,
  ): Promise<void> {
    await withTenantTransaction(
      this.database,
      {
        tenantId: delivery.tenant_id,
        actorId: null,
        subject: `worker:webhook:${connectorKey}`,
        requestId: delivery.id,
      },
      async (transaction) => {
        await sql`update integrations.webhook_deliveries
          set state = ${state}, processed_at = now(), normalized_event = ${JSON.stringify(envelope)}::jsonb,
              last_error = ${error}, claimed_at = null, claimed_by = null
          where id = ${delivery.id}::uuid and state = 'PROCESSING' and claimed_by = ${this.workerId}`.execute(
          transaction,
        );
      },
    );
  }
}

function messagingChannels(
  connector: Connector,
): readonly NonNullable<MessagingConnector['messagingChannels']>[number][] {
  if (!isMessagingConnector(connector)) return [];
  return [...connector.messagingChannels];
}

function isMessagingConnector(
  connector: Connector,
): connector is MessagingConnector & Required<Pick<MessagingConnector, 'messagingChannels'>> {
  return (
    typeof (connector as Partial<MessagingConnector>).sendMessage === 'function' &&
    Array.isArray((connector as Partial<MessagingConnector>).messagingChannels)
  );
}
