import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConnectorRegistry } from '@platform/connectors';
import { sql, withTenantTransaction } from '@platform/database';
import { ApiDatabaseService } from './api-database.service.js';

export type WebhookIngressResult =
  | { kind: 'accepted'; deliveryId: string }
  | { kind: 'duplicate'; deliveryId: string }
  | { kind: 'unknown_connection' }
  | { kind: 'disabled_connection' }
  | { kind: 'invalid_signature' }
  | { kind: 'invalid_payload' }
  | { kind: 'unknown_connector' };

interface ResolvedConnection {
  tenant_id: string;
  connection_id: string;
  connector_key: string;
  connection_status: string;
  // Opaque typed reference + bounded settings for per-connection webhook
  // secret resolution (migration 0053). Never a secret value.
  secret_reference: string | null;
  settings: Record<string, unknown> | null;
}

@Injectable()
export class WebhookIngressService {
  public constructor(
    private readonly connectors: ConnectorRegistry,
    private readonly database: ApiDatabaseService,
  ) {}

  public async ingest(input: {
    connectorKey: string;
    connectionId: string;
    headers: Headers;
    rawBody: Uint8Array;
    payload: Record<string, unknown>;
    correlationId: string;
  }): Promise<WebhookIngressResult> {
    // Malformed identifiers answer exactly like an unknown connection:
    // casting a non-UUID in SQL would 500 and enumerate the route shape.
    if (!isUuid(input.connectionId) || !connectorKeyPattern.test(input.connectorKey)) {
      return { kind: 'unknown_connection' };
    }
    let connector;
    try {
      connector = this.connectors.get(input.connectorKey);
    } catch {
      return { kind: 'unknown_connector' };
    }
    const connection = await this.resolveConnection(input.connectorKey, input.connectionId);
    if (!connection) return { kind: 'unknown_connection' };
    if (connection.connection_status !== 'CONNECTED') return { kind: 'disabled_connection' };
    // Per-connection webhook secret: real adapters resolve it from the
    // connection's secret reference at verify time (audit P1-5). A missing
    // reference fails verification closed inside the adapter.
    const verified = await connector.verifyWebhook({
      headers: input.headers,
      rawBody: input.rawBody,
      settings: connection.settings ?? {},
      ...(connection.secret_reference ? { secretReference: connection.secret_reference } : {}),
    });
    if (!verified) return { kind: 'invalid_signature' };

    // Multi-event fan-out where the connector supports it (Meta
    // Instagram/Messenger): one deduped delivery row per actionable event,
    // all carrying the same verified raw payload. Single-event connectors
    // keep the original contract. An empty fan-out is a verified delivery
    // with no actionable event (echo/read watermark): acknowledge it
    // without persisting, so the provider does not retry it forever.
    let identifiedList: readonly { deliveryId: string; eventType: string }[];
    try {
      identifiedList = connector.identifyWebhooks
        ? connector.identifyWebhooks({ headers: input.headers, body: input.payload })
        : [connector.identifyWebhook({ headers: input.headers, body: input.payload })];
    } catch {
      return { kind: 'invalid_payload' };
    }
    if (identifiedList.length === 0) {
      return { kind: 'accepted', deliveryId: 'no-actionable-events' };
    }
    if (
      identifiedList.length > maximumWebhookFanout ||
      identifiedList.some(
        (identified) =>
          identified.deliveryId.length < 1 ||
          identified.deliveryId.length > 512 ||
          identified.eventType.length < 1 ||
          identified.eventType.length > 200,
      )
    ) {
      return { kind: 'invalid_payload' };
    }
    const firstDeliveryId = identifiedList[0]?.deliveryId ?? 'no-actionable-events';
    return withTenantTransaction(
      this.database.database,
      {
        tenantId: connection.tenant_id,
        actorId: null,
        subject: `webhook:${connection.connector_key}`,
        requestId: input.correlationId,
      },
      async (transaction) => {
        let insertedAny = false;
        for (const identified of identifiedList) {
          const dedupeKey = createHash('sha256')
            .update(`${connection.connection_id}:${identified.deliveryId}`)
            .digest('hex');
          const inserted = await sql<{ id: string }>`insert into integrations.webhook_deliveries (
            tenant_id, connection_id, provider_delivery_id, event_type, signature_valid,
            headers, payload, dedupe_key
          ) values (
            ${connection.tenant_id}::uuid, ${connection.connection_id}::uuid,
            ${identified.deliveryId}, ${identified.eventType}, true,
            ${JSON.stringify(safeHeaders(input.headers))}::jsonb,
            ${JSON.stringify(input.payload)}::jsonb, ${dedupeKey}
          ) on conflict (tenant_id, connection_id, dedupe_key) do nothing returning id`.execute(
            transaction,
          );
          const insertedId = inserted.rows[0]?.id;
          if (!insertedId) continue;
          insertedAny = true;
          await sql`insert into platform.outbox_events (
            tenant_id, event_type, source, correlation_id, causation_id, actor_type,
            resource_type, resource_id, data, dedupe_key
          ) values (
            ${connection.tenant_id}::uuid, 'integrations.webhook.received', 'webhook-ingress',
            ${input.correlationId}, ${insertedId}, 'INTEGRATION', 'webhook_delivery',
            ${insertedId}, ${JSON.stringify({ deliveryId: insertedId })}::jsonb,
            ${`webhook:${insertedId}`}
          )`.execute(transaction);
        }
        return insertedAny
          ? { kind: 'accepted' as const, deliveryId: firstDeliveryId }
          : { kind: 'duplicate' as const, deliveryId: firstDeliveryId };
      },
    );
  }

  /**
   * Provider subscription handshake (Meta hub.challenge). Returns the
   * challenge to echo only when the connector supports it, the connection
   * is CONNECTED, and the presented verify token matches this connection's
   * secret. Every failure returns null so callers answer uniformly.
   */
  public async verifyChallenge(input: {
    connectorKey: string;
    connectionId: string;
    query: Readonly<Record<string, string | undefined>>;
  }): Promise<string | null> {
    if (!isUuid(input.connectionId) || !connectorKeyPattern.test(input.connectorKey)) {
      return null;
    }
    let connector;
    try {
      connector = this.connectors.get(input.connectorKey);
    } catch {
      return null;
    }
    if (!connector.verifyWebhookChallenge) return null;
    const connection = await this.resolveConnection(input.connectorKey, input.connectionId);
    if (!connection || connection.connection_status !== 'CONNECTED') return null;
    return connector.verifyWebhookChallenge({
      query: input.query,
      settings: connection.settings ?? {},
      ...(connection.secret_reference ? { secretReference: connection.secret_reference } : {}),
    });
  }

  private async resolveConnection(
    connectorKey: string,
    connectionId: string,
  ): Promise<ResolvedConnection | undefined> {
    const result =
      await sql<ResolvedConnection>`select * from integrations.resolve_webhook_connection(
      ${connectorKey}, ${connectionId}::uuid
    )`.execute(this.database.database);
    return result.rows[0];
  }
}

function safeHeaders(headers: Headers): Record<string, string> {
  const allowed = new Set([
    'content-type',
    'user-agent',
    'x-request-id',
    'x-github-delivery',
    'x-shopify-webhook-id',
    'x-meta-delivery-id',
  ]);
  return Object.fromEntries(
    [...headers.entries()].filter(([name]) => allowed.has(name.toLowerCase())),
  );
}

export function parseWebhookJson(rawBody: Uint8Array): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error('Webhook payload must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function correlationId(value: string | undefined): string {
  return value && value.length <= 128 ? value : randomUUID();
}

const connectorKeyPattern = /^[a-z][a-z0-9-]{1,63}$/;

/** Bound on delivery rows one verified payload may fan out into. */
const maximumWebhookFanout = 200;

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
}
