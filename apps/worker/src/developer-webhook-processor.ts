import { lookup } from 'node:dns/promises';
import { createEnvSecretResolver, type SecretResolver } from '@platform/connectors';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import {
  DeveloperError,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_DELIVERY_TIMEOUT_MS,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  assertResolvedAddressesPublic,
  deriveWebhookSecret,
  shouldDisableSubscription,
  signWebhookPayload,
  validateWebhookUrl,
  webhookDeliveryOutcome,
  webhookRetryDelaySeconds,
} from '@platform/developer';

/**
 * Outbound developer webhook delivery (workstream 15).
 *
 * Flow, respecting provider-call-after-commit: the domain transaction
 * commits its outbox event; this processor materializes delivery rows
 * for matching active subscriptions (SECURITY DEFINER, migration 0060),
 * claims due deliveries under a lease, and only then makes the HTTPS
 * call. Results are recorded in a fresh tenant-scoped transaction:
 * status, response code and latency — never the response body.
 *
 * SSRF posture: the URL was validated at subscription create; here it is
 * re-validated, the hostname is resolved and every answer must be a
 * public address, redirects are not followed, and the call times out.
 * Residual: the HTTP client re-resolves on connect, so a TTL-0 DNS
 * rebinding race between check and connect is documented, not closed,
 * until connection pinning lands (docs/DEVELOPER_PLATFORM.md).
 *
 * Retries are bounded (see @platform/developer policy); a subscription
 * that keeps failing is disabled with a plain reason and an outbox
 * event, and stops receiving deliveries until a person re-enables it.
 */

export interface ClaimedDelivery {
  deliveryId: string;
  tenantId: string;
  subscriptionId: string;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
  subscriptionUrl: string;
  secretSalt: string;
  secretReference: string;
}

export interface DeliveryResult {
  status: 'delivered' | 'pending' | 'dead';
  attempts: number;
  nextAttemptAt: string;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  subscriptionDisabled: boolean;
}

export type WebhookFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number }>;

export type HostnameResolver = (hostname: string) => Promise<string[]>;

const defaultResolver: HostnameResolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
};

const defaultFetch: WebhookFetch = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  // Drain and discard: the body is never stored or logged.
  await response.arrayBuffer().catch(() => undefined);
  return { status: response.status };
};

/** Storage port so unit tests can fake persistence without a database. */
export interface DeveloperWebhookStore {
  materialize(limit: number): Promise<number>;
  claim(workerId: string, batchSize: number): Promise<ClaimedDelivery[]>;
  recordResult(delivery: ClaimedDelivery, result: DeliveryResult, workerId: string): Promise<void>;
}

export class DeveloperWebhookProcessor {
  private readonly store: DeveloperWebhookStore;

  public constructor(
    database: PlatformDatabase,
    private readonly workerId: string,
    private readonly options: {
      secrets?: SecretResolver;
      fetchImpl?: WebhookFetch;
      resolveHostname?: HostnameResolver;
      now?: () => Date;
      store?: DeveloperWebhookStore;
    } = {},
  ) {
    this.store = options.store ?? new SqlDeveloperWebhookStore(database);
  }

  public async processBatch(batchSize = 25): Promise<number> {
    await this.store.materialize(200);
    const claimed = await this.store.claim(this.workerId, batchSize);
    for (const delivery of claimed) {
      const result = await this.deliver(delivery);
      await this.store.recordResult(delivery, result, this.workerId);
    }
    return claimed.length;
  }

  /** One delivery attempt. Never throws: every outcome is a result row. */
  public async deliver(delivery: ClaimedDelivery): Promise<DeliveryResult> {
    const now = this.options.now?.() ?? new Date();
    const attempt = delivery.attempts + 1;
    const startedAt = Date.now();
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const { url, hostname, isIpLiteral } = validateWebhookUrl(delivery.subscriptionUrl);
      if (!isIpLiteral) {
        const resolve = this.options.resolveHostname ?? defaultResolver;
        assertResolvedAddressesPublic(hostname, await resolve(hostname));
      }
      const secret = await this.signingSecret(delivery);
      const body = JSON.stringify(delivery.payload);
      const timestampSeconds = Math.floor(now.getTime() / 1000);
      const fetchImpl = this.options.fetchImpl ?? defaultFetch;
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Platform-Webhooks/1.0',
          [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(secret, timestampSeconds, body),
          [WEBHOOK_TIMESTAMP_HEADER]: String(timestampSeconds),
          [WEBHOOK_EVENT_HEADER]: delivery.eventType,
          [WEBHOOK_DELIVERY_HEADER]: delivery.deliveryId,
        },
        body,
        signal: AbortSignal.timeout(WEBHOOK_DELIVERY_TIMEOUT_MS),
      });
      statusCode = response.status;
      if (statusCode < 200 || statusCode >= 300)
        error = `Receiver answered HTTP ${String(statusCode)}`;
    } catch (caught) {
      error =
        caught instanceof DeveloperError
          ? caught.message
          : caught instanceof Error
            ? boundedError(caught)
            : 'Delivery failed';
    }
    const outcome = webhookDeliveryOutcome({ statusCode, attempt });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      status: outcome === 'delivered' ? 'delivered' : outcome === 'retry' ? 'pending' : 'dead',
      attempts: attempt,
      nextAttemptAt: new Date(
        now.getTime() + webhookRetryDelaySeconds(attempt) * 1000,
      ).toISOString(),
      statusCode,
      latencyMs,
      error: outcome === 'delivered' ? null : (error ?? 'Delivery failed').slice(0, 500),
      // Decided against the stored consecutive-failure count in
      // recordResult; deliver() alone cannot know it.
      subscriptionDisabled: false,
    };
  }

  private async signingSecret(delivery: ClaimedDelivery): Promise<string> {
    const secrets = this.options.secrets ?? createEnvSecretResolver();
    let master: string;
    try {
      master = (await secrets.resolve(delivery.secretReference)).reveal();
    } catch {
      throw new DeveloperError(
        'signing_not_configured',
        'Webhook signing master is not configured on this deployment.',
      );
    }
    return deriveWebhookSecret({
      masterSecret: master,
      tenantId: delivery.tenantId,
      subscriptionId: delivery.subscriptionId,
      salt: delivery.secretSalt,
    });
  }
}

function boundedError(error: Error): string {
  // Network errors can embed the target URL; keep only the error name
  // and a bounded message, never headers or bodies.
  return `${error.name}: ${error.message}`.slice(0, 500);
}

class SqlDeveloperWebhookStore implements DeveloperWebhookStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async materialize(limit: number): Promise<number> {
    const result = await sql<{ materialized: number }>`
      select developer.materialize_webhook_deliveries(${limit}) as materialized`.execute(
      this.database,
    );
    return result.rows[0]?.materialized ?? 0;
  }

  public async claim(workerId: string, batchSize: number): Promise<ClaimedDelivery[]> {
    const result = await sql<{
      delivery_id: string;
      tenant_id: string;
      subscription_id: string;
      event_type: string;
      payload: Record<string, unknown>;
      attempts: number;
      subscription_url: string;
      secret_salt: string;
      secret_reference: string;
    }>`select * from developer.claim_webhook_deliveries(${workerId}, ${batchSize}, 120)`.execute(
      this.database,
    );
    return result.rows.map((row) => ({
      deliveryId: row.delivery_id,
      tenantId: row.tenant_id,
      subscriptionId: row.subscription_id,
      eventType: row.event_type,
      payload: row.payload,
      attempts: row.attempts,
      subscriptionUrl: row.subscription_url,
      secretSalt: row.secret_salt,
      secretReference: row.secret_reference,
    }));
  }

  public async recordResult(
    delivery: ClaimedDelivery,
    result: DeliveryResult,
    workerId: string,
  ): Promise<void> {
    const context = {
      tenantId: delivery.tenantId,
      actorId: null,
      subject: 'worker:developer-webhooks',
      requestId: delivery.deliveryId,
    };
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`
        update developer.webhook_deliveries set
          status = ${result.status},
          attempts = ${result.attempts},
          next_attempt_at = ${result.nextAttemptAt}::timestamptz,
          claimed_at = null,
          claimed_by = null,
          last_status_code = ${result.statusCode},
          last_latency_ms = ${result.latencyMs},
          last_error = ${result.error},
          delivered_at = case when ${result.status} = 'delivered' then now() else null end
        where tenant_id = ${delivery.tenantId}::uuid
          and id = ${delivery.deliveryId}::uuid
          and claimed_by = ${workerId}`.execute(transaction);

      if (result.status === 'delivered') {
        await sql`
          update developer.webhook_subscriptions
          set consecutive_failures = 0
          where tenant_id = ${delivery.tenantId}::uuid
            and id = ${delivery.subscriptionId}::uuid`.execute(transaction);
        return;
      }
      if (result.status !== 'dead') return;

      // Only exhausted deliveries count toward auto-disable; a delivery
      // still retrying has not finally failed yet.
      const updated = await sql<{ consecutive_failures: number; status: string }>`
        update developer.webhook_subscriptions
        set consecutive_failures = consecutive_failures + 1
        where tenant_id = ${delivery.tenantId}::uuid
          and id = ${delivery.subscriptionId}::uuid
        returning consecutive_failures, status`.execute(transaction);
      const row = updated.rows[0];
      if (!row || row.status !== 'active' || !shouldDisableSubscription(row.consecutive_failures))
        return;
      const reason = `Disabled automatically after ${String(row.consecutive_failures)} deliveries failed. Check the receiver, then enable it again.`;
      await sql`
        update developer.webhook_subscriptions
        set status = 'disabled', disabled_reason = ${reason}
        where tenant_id = ${delivery.tenantId}::uuid
          and id = ${delivery.subscriptionId}::uuid`.execute(transaction);
      await sql`
        insert into platform.outbox_events (
          tenant_id, event_type, source, correlation_id, causation_id,
          actor_type, actor_id, resource_type, resource_id, data, dedupe_key
        ) values (
          ${delivery.tenantId}::uuid, 'developer.webhook.disabled', 'developer',
          ${delivery.deliveryId}, ${delivery.deliveryId}, 'SYSTEM', null,
          'developer.webhook_subscription', ${delivery.subscriptionId},
          ${JSON.stringify({
            subscriptionId: delivery.subscriptionId,
            reason,
            consecutiveFailures: row.consecutive_failures,
          })}::jsonb,
          ${`developer.webhook.auto_disabled:${delivery.subscriptionId}:${String(row.consecutive_failures)}`}
        )
        on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
        transaction,
      );
    });
  }
}
