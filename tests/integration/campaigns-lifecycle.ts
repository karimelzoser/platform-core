import assert from 'node:assert/strict';
import { CommandAuthorizer, OpaClient } from '@platform/authorization';
import { CommandExecutor, type TenantRequestContext } from '@platform/command-execution';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { ApiDatabaseService } from '../../apps/api/src/api-database.service.js';
import { CampaignsService } from '../../apps/api/src/campaigns.service.js';
import { MessagingService } from '../../apps/api/src/messaging.service.js';

const tenantA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const tenantB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const actorA = '11111111-1111-1111-1111-111111111111';
const actorB = '22222222-2222-2222-2222-222222222222';
const approverA = '14141414-1414-1414-1414-141414141414';
const storeA = 'aaaaaaaa-0000-0000-0000-000000000501';
const connectionA = 'aaaaaaaa-0000-0000-0000-000000000002';
const eligibleCustomer = 'aaaaaaaa-0000-0000-0000-000000000951';
const optedOutCustomer = 'aaaaaaaa-0000-0000-0000-000000000952';
const unknownCustomer = 'aaaaaaaa-0000-0000-0000-000000000953';
const conversationA = 'aaaaaaaa-0000-0000-0000-000000000954';
const consentDeliveryA = 'aaaaaaaa-0000-0000-0000-000000000955';
const orderA = 'aaaaaaaa-0000-0000-0000-000000000956';

const permissions = [
  'campaigns.read',
  'campaigns.create',
  'campaigns.update',
  'campaigns.send',
  'campaigns.stop',
  'campaigns.audiences.manage',
  'messaging.conversations.reply',
] as const;

function context(
  tenantId: string,
  actorId: string,
  suffix: string,
  actorPermissions: readonly string[] = permissions,
): TenantRequestContext {
  return {
    tenantId,
    actorId,
    subject: `campaigns-lifecycle-${suffix}`,
    requestId: `campaigns-lifecycle-${suffix}`,
    correlationId: `campaigns-lifecycle-${suffix}`,
    actorType: 'USER',
    permissions: actorPermissions,
  };
}

const contextA = context(tenantA, actorA, 'a');
const contextB = context(tenantB, actorB, 'b');
const approverContext = context(tenantA, approverA, 'approver', ['policy.approvals.decide']);
const consentWorkerContext: TenantRequestContext = {
  tenantId: tenantA,
  actorId: null,
  subject: 'worker:webhook:test-connector',
  requestId: 'campaigns-lifecycle-consent-worker',
  correlationId: 'campaigns-lifecycle-consent-worker',
  actorType: 'SERVICE',
  permissions: [],
};

/** Approves a requested campaign approval as a second operator would. */
async function approve(database: PlatformDatabase, approvalId: string): Promise<void> {
  await withTenantTransaction(database, approverContext, async (transaction) => {
    const updated = await sql<{ id: string }>`update policy.approval_requests
      set status = 'APPROVED', decided_by = ${approverA}::uuid, decided_at = now(),
          updated_at = now()
      where id = ${approvalId}::uuid and status = 'REQUESTED'
        and requested_by is distinct from ${approverA}::uuid
      returning id`.execute(transaction);
    assert.ok(updated.rows[0], 'Approval request was not approvable by a second operator');
  });
}

async function main(): Promise<void> {
  const databaseService = new ApiDatabaseService();
  const database = databaseService.database;
  try {
    await withTenantTransaction(database, approverContext, async (transaction) => {
      await sql`insert into identity.users (id, keycloak_subject, email)
        values (${approverA}::uuid, 'campaigns-lifecycle-approver', 'campaigns-approver@example.test')
        on conflict (id) do nothing`.execute(transaction);
    });

    await withTenantTransaction(database, contextA, async (transaction) => {
      for (const [id, name] of [
        [eligibleCustomer, 'Campaign Eligible Customer'],
        [optedOutCustomer, 'Campaign Opted Out Customer'],
        [unknownCustomer, 'Campaign Unknown Consent Customer'],
      ] as const) {
        await sql`insert into crm.customers (id, tenant_id, display_name)
          values (${id}::uuid, ${tenantA}::uuid, ${name})
          on conflict (id) do nothing`.execute(transaction);
      }
      await sql`update integrations.connections set status = 'CONNECTED', updated_at = now()
        where id = ${connectionA}::uuid`.execute(transaction);
      await sql`insert into messaging.conversations (
          id, tenant_id, customer_id, channel, provider_conversation_id, connection_id, status, mode
        ) values (
          ${conversationA}::uuid, ${tenantA}::uuid, ${eligibleCustomer}::uuid, 'EMAIL',
          'campaigns-lifecycle-conversation', ${connectionA}::uuid, 'OPEN', 'HUMAN'
        ) on conflict (id) do update set customer_id = excluded.customer_id,
          channel = excluded.channel, provider_conversation_id = excluded.provider_conversation_id,
          connection_id = excluded.connection_id, status = 'OPEN'`.execute(transaction);
      await sql`insert into crm.communication_preferences (
          tenant_id, customer_id, channel, status, source, captured_at, reason
        ) values (
          ${tenantA}::uuid, ${optedOutCustomer}::uuid, 'EMAIL', 'OPTED_OUT',
          'integration-fixture', now(), 'Campaign lifecycle opt-out'
        ) on conflict (tenant_id, customer_id, channel) do update set
          status = 'OPTED_OUT', suppressed_until = null, updated_at = now()`.execute(transaction);
      await sql`insert into commerce.orders (
          id, tenant_id, store_id, customer_id, order_number, status, financial_status,
          fulfillment_status, currency, subtotal_minor, total_minor, source, placed_at
        ) values (
          ${orderA}::uuid, ${tenantA}::uuid, ${storeA}::uuid, ${eligibleCustomer}::uuid,
          'CAMPAIGNS-LIFECYCLE-1001', 'CONFIRMED', 'PAID', 'UNFULFILLED', 'EGP',
          12500, 12500, 'campaigns-lifecycle', now() + interval '1 hour'
        ) on conflict (id) do update set
          customer_id = excluded.customer_id, status = 'CONFIRMED',
          total_minor = excluded.total_minor, placed_at = excluded.placed_at`.execute(transaction);
    });

    // Verified provider-webhook consent evidence for the eligible customer.
    await withTenantTransaction(database, consentWorkerContext, async (transaction) => {
      await sql`insert into integrations.webhook_deliveries (
          id, tenant_id, connection_id, provider_delivery_id, event_type,
          signature_valid, replay_valid, headers, payload, dedupe_key, state,
          attempts, claimed_by, claimed_at, next_attempt_at
        ) values (
          ${consentDeliveryA}::uuid, ${tenantA}::uuid, ${connectionA}::uuid,
          'campaigns-consent-provider-delivery', 'consent.updated', true, true,
          '{}'::jsonb, '{}'::jsonb, 'campaigns-consent-evidence', 'PROCESSING',
          1, 'campaigns-consent-worker', now(), now()
        ) on conflict (id) do update set
          state = 'PROCESSING', signature_valid = true, replay_valid = true,
          claimed_by = 'campaigns-consent-worker', claimed_at = now(), last_error = null`.execute(
        transaction,
      );
      await sql`insert into crm.communication_consent_evidence (
          tenant_id, customer_id, channel, webhook_delivery_id,
          provider_consent_id, occurred_at, metadata
        ) values (
          ${tenantA}::uuid, ${eligibleCustomer}::uuid, 'EMAIL', ${consentDeliveryA}::uuid,
          'campaigns-consent-verified', now(), '{"connectorKey":"test-connector"}'::jsonb
        ) on conflict (tenant_id, customer_id, channel, provider_consent_id) do nothing`.execute(
        transaction,
      );
      await sql`insert into crm.communication_preferences (
          tenant_id, customer_id, channel, status, source, captured_at, metadata
        ) values (
          ${tenantA}::uuid, ${eligibleCustomer}::uuid, 'EMAIL', 'OPTED_IN',
          'provider_webhook',
          (select occurred_at from crm.communication_consent_evidence
            where webhook_delivery_id = ${consentDeliveryA}::uuid
              and customer_id = ${eligibleCustomer}::uuid and channel = 'EMAIL' limit 1),
          ${JSON.stringify({
            evidenceType: 'VERIFIED_PROVIDER_WEBHOOK',
            webhookDeliveryId: consentDeliveryA,
          })}::jsonb
        ) on conflict (tenant_id, customer_id, channel) do update set
          status = 'OPTED_IN', source = 'provider_webhook',
          captured_at = excluded.captured_at, suppressed_until = null,
          metadata = excluded.metadata, updated_at = now()`.execute(transaction);
    });

    const opaUrl = process.env.OPA_URL;
    assert.ok(opaUrl, 'OPA_URL is required for campaigns integration');
    const commands = new CommandExecutor(
      database,
      new CommandAuthorizer(
        new OpaClient({ endpoint: new URL('/v1/data/platform/authorization/decision', opaUrl) }),
      ),
    );
    const campaigns = new CampaignsService(
      database,
      commands,
      new MessagingService(databaseService, commands),
    );

    const audience = await campaigns.createAudience(contextA, 'campaigns-audience-a', {
      name: 'Lifecycle audience',
      customerIds: [eligibleCustomer, optedOutCustomer, unknownCustomer],
    });
    assert.equal(audience.result.memberCount, 3);
    await assert.rejects(
      campaigns.createAudience(contextB, 'campaigns-cross-tenant-audience', {
        name: 'Cross tenant audience',
        customerIds: [eligibleCustomer],
      }),
      /Active CRM customer was not found/u,
    );

    const campaignInput = {
      audienceId: audience.result.audienceId,
      name: 'Lifecycle campaign',
      channel: 'EMAIL' as const,
      messageBody: 'Your lifecycle campaign message.',
      timezone: 'UTC',
      sendWindowStart: '00:00',
      sendWindowEnd: '23:59',
      batchSize: 10,
      rateLimitPerMinute: 60,
      attributionWindowHours: 168,
      costPerRecipientMinor: 25,
      currencyCode: 'EGP',
    };
    const campaign = await campaigns.createCampaign(
      contextA,
      'campaigns-campaign-a',
      campaignInput,
    );
    const campaignReplay = await campaigns.createCampaign(
      contextA,
      'campaigns-campaign-a',
      campaignInput,
    );
    assert.equal(campaignReplay.replayed, true);
    assert.equal(campaignReplay.result.campaignId, campaign.result.campaignId);
    const campaignId = campaign.result.campaignId;

    const scheduled = await campaigns.scheduleCampaign(contextA, 'campaigns-schedule-a', {
      campaignId,
      scheduledAt: new Date(Date.now() - 60_000).toISOString(),
    });
    assert.equal(scheduled.result.totalRecipients, 3);
    assert.equal(scheduled.result.eligibleRecipients, 1);
    assert.equal(scheduled.result.suppressedRecipients, 2);
    assert.match(scheduled.result.workflowId, /^campaigns:/u);

    // Launch without approval evidence must be refused by OPA policy.
    await assert.rejects(
      campaigns.launchCampaign(contextA, 'campaigns-launch-unapproved', campaignId),
    );

    const launchApproval = await campaigns.requestApproval(contextA, {
      campaignId,
      operation: 'launch',
    });
    await approve(database, launchApproval.approvalId);
    const launched = await campaigns.launchCampaign(
      contextA,
      'campaigns-launch-a',
      campaignId,
      launchApproval.approvalId,
    );
    assert.equal(launched.result.status, 'RUNNING');

    const pauseApproval = await campaigns.requestApproval(contextA, {
      campaignId,
      operation: 'pause',
    });
    await approve(database, pauseApproval.approvalId);
    assert.equal(
      (
        await campaigns.pauseCampaign(
          contextA,
          'campaigns-pause-a',
          campaignId,
          pauseApproval.approvalId,
        )
      ).result.status,
      'PAUSED',
    );
    await assert.rejects(
      campaigns.dispatchBatch(contextA, 'campaigns-dispatch-paused', campaignId),
      /Only a running campaign can dispatch/u,
    );

    const resumeApproval = await campaigns.requestApproval(contextA, {
      campaignId,
      operation: 'resume',
    });
    await approve(database, resumeApproval.approvalId);
    assert.equal(
      (
        await campaigns.resumeCampaign(
          contextA,
          'campaigns-resume-a',
          campaignId,
          resumeApproval.approvalId,
        )
      ).result.status,
      'RUNNING',
    );

    const dispatched = await campaigns.dispatchBatch(contextA, 'campaigns-dispatch-a', campaignId);
    assert.equal(dispatched.queued, 1);
    assert.equal(dispatched.remaining, 0);
    const dispatchedReplay = await campaigns.dispatchBatch(
      contextA,
      'campaigns-dispatch-a',
      campaignId,
    );
    assert.equal(dispatchedReplay.queued, 0, 'Retry must not queue a second send');

    await withTenantTransaction(database, contextA, async (transaction) => {
      const messages = await sql<{ count: string }>`select count(*)::text as count
        from messaging.messages
        where conversation_id = ${conversationA}::uuid and direction = 'OUTBOUND'
          and body = 'Your lifecycle campaign message.'`.execute(transaction);
      assert.equal(messages.rows[0]?.count, '1', 'Campaign dispatch duplicated a message');
      const usage = await sql<{ count: string }>`select count(*)::text as count
        from platform.usage_records where meter_key = 'campaigns.recipient.queued'`.execute(
        transaction,
      );
      assert.equal(usage.rows[0]?.count, '1');
      await sql`update messaging.messages
        set delivery_status = 'DELIVERED', delivered_at = now()
        where conversation_id = ${conversationA}::uuid and direction = 'OUTBOUND'
          and body = 'Your lifecycle campaign message.'`.execute(transaction);
    });

    const synced = await campaigns.syncReceipts(contextA, 'campaigns-receipts-a', campaignId);
    assert.equal(synced.result.updated, 1);

    const attributed = await campaigns.attributeConversion(contextA, 'campaigns-attribution-a', {
      campaignId,
      orderId: orderA,
    });
    assert.equal(attributed.result.valueMinor, '12500');
    const attributedReplay = await campaigns.attributeConversion(
      contextA,
      'campaigns-attribution-a-again',
      { campaignId, orderId: orderA },
    );
    assert.equal(attributedReplay.result.attributionId, attributed.result.attributionId);

    const dashboardA = await campaigns.dashboard(contextA);
    const row = dashboardA.campaigns.find((item) => item.id === campaignId);
    assert.ok(row);
    assert.equal(row.deliveredCount, 1);
    assert.equal(row.conversions, 1);
    assert.equal(row.status, 'COMPLETED');

    const dashboardB = await campaigns.dashboard(contextB);
    assert.equal(
      dashboardB.campaigns.some((item) => item.id === campaignId),
      false,
      'Tenant B can read Tenant A campaign',
    );
    assert.equal(
      dashboardB.audiences.some((item) => item.id === audience.result.audienceId),
      false,
      'Tenant B can read Tenant A audience',
    );

    await withTenantTransaction(database, contextA, async (transaction) => {
      const [audit, outbox, timeline] = await Promise.all([
        sql<{ count: string }>`select count(*)::text as count from platform.audit_log
          where action like 'campaigns.%'`.execute(transaction),
        sql<{ count: string }>`select count(*)::text as count from platform.outbox_events
          where event_type like 'campaigns.%'`.execute(transaction),
        sql<{ count: string }>`select count(*)::text as count from campaigns.timeline
          where campaign_id = ${campaignId}::uuid`.execute(transaction),
      ]);
      assert.ok(Number(audit.rows[0]?.count ?? '0') >= 8);
      assert.ok(Number(outbox.rows[0]?.count ?? '0') >= 8);
      assert.ok(Number(timeline.rows[0]?.count ?? '0') >= 5);
    });
  } finally {
    await databaseService.onModuleDestroy();
  }
}

await main();
