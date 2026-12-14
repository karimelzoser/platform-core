import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ResolvedSecret, parseSecretReference, type SecretResolver } from '@platform/connectors';
import type { PlatformDatabase } from '@platform/database';
import {
  deriveWebhookSecret,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
} from '@platform/developer';
import {
  DeveloperWebhookProcessor,
  type ClaimedDelivery,
  type DeliveryResult,
  type DeveloperWebhookStore,
} from './developer-webhook-processor.js';

const NOW = new Date('2026-12-14T08:00:00.000Z');
const MASTER = 'test-signing-master-not-real';

const testSecrets: SecretResolver = {
  resolve: (reference: string) =>
    Promise.resolve(new ResolvedSecret(MASTER, parseSecretReference(reference))),
};

function delivery(overrides: Partial<ClaimedDelivery> = {}): ClaimedDelivery {
  return {
    deliveryId: 'dddddddd-0000-0000-0000-000000000001',
    tenantId: 'aaaaaaaa-0000-0000-0000-000000000001',
    subscriptionId: 'cccccccc-0000-0000-0000-000000000001',
    eventType: 'tickets.record.created',
    payload: { id: 'evt-1', type: 'tickets.record.created', data: { ticketId: 't-1' } },
    attempts: 0,
    subscriptionUrl: 'https://hooks.example.com/inbound',
    secretSalt: 'aa'.repeat(16),
    secretReference: 'secret://env/developer/webhook-signing-master',
    ...overrides,
  };
}

class FixtureStore implements DeveloperWebhookStore {
  public materialized = 0;
  public readonly recorded: { delivery: ClaimedDelivery; result: DeliveryResult }[] = [];
  public constructor(private readonly claimed: ClaimedDelivery[]) {}
  public materialize(): Promise<number> {
    this.materialized += 1;
    return Promise.resolve(0);
  }
  public claim(): Promise<ClaimedDelivery[]> {
    return Promise.resolve(this.claimed);
  }
  public recordResult(d: ClaimedDelivery, result: DeliveryResult): Promise<void> {
    this.recorded.push({ delivery: d, result });
    return Promise.resolve();
  }
}

function processor(options: {
  store?: FixtureStore;
  status?: number;
  resolveHostname?: (hostname: string) => Promise<string[]>;
  secrets?: SecretResolver;
  captured?: { url: string; headers: Record<string, string>; body: string }[];
}) {
  return new DeveloperWebhookProcessor({} as PlatformDatabase, 'worker-1', {
    secrets: options.secrets ?? testSecrets,
    now: () => NOW,
    resolveHostname: options.resolveHostname ?? (() => Promise.resolve(['93.184.216.34'])),
    fetchImpl: (url, init) => {
      options.captured?.push({ url, headers: init.headers, body: init.body });
      return Promise.resolve({ status: options.status ?? 200 });
    },
    ...(options.store ? { store: options.store } : {}),
  });
}

void describe('developer webhook delivery', () => {
  void it('signs the payload so the receiver can verify with the shown secret', async () => {
    const captured: { url: string; headers: Record<string, string>; body: string }[] = [];
    const result = await processor({ captured }).deliver(delivery());
    assert.equal(result.status, 'delivered');
    assert.equal(result.statusCode, 200);
    assert.equal(result.attempts, 1);
    const sent = captured[0];
    assert.ok(sent);
    const secret = deriveWebhookSecret({
      masterSecret: MASTER,
      tenantId: delivery().tenantId,
      subscriptionId: delivery().subscriptionId,
      salt: delivery().secretSalt,
    });
    assert.equal(
      verifyWebhookSignature({
        secret,
        header: sent.headers[WEBHOOK_SIGNATURE_HEADER] ?? '',
        body: sent.body,
        nowSeconds: Math.floor(NOW.getTime() / 1000),
      }),
      true,
    );
    assert.equal(sent.headers['x-platform-event'], 'tickets.record.created');
  });

  void it('retries 5xx with backoff and dies on other 4xx', async () => {
    const retry = await processor({ status: 503 }).deliver(delivery());
    assert.equal(retry.status, 'pending');
    assert.ok(new Date(retry.nextAttemptAt).getTime() > NOW.getTime());
    const dead = await processor({ status: 404 }).deliver(delivery());
    assert.equal(dead.status, 'dead');
    const exhausted = await processor({ status: 500 }).deliver(delivery({ attempts: 7 }));
    assert.equal(exhausted.status, 'dead');
    assert.equal(exhausted.attempts, 8);
  });

  void it('refuses delivery when DNS resolves to a private address', async () => {
    const captured: { url: string; headers: Record<string, string>; body: string }[] = [];
    const result = await processor({
      captured,
      resolveHostname: () => Promise.resolve(['10.0.0.5']),
    }).deliver(delivery());
    assert.equal(captured.length, 0);
    assert.equal(result.statusCode, null);
    assert.match(result.error ?? '', /non-public/);
  });

  void it('refuses a stored URL that no longer passes the SSRF guard', async () => {
    const result = await processor({}).deliver(
      delivery({ subscriptionUrl: 'https://169.254.169.254/latest/meta-data' }),
    );
    assert.equal(result.statusCode, null);
    assert.match(result.error ?? '', /public internet/);
  });

  void it('fails closed when the signing master is not configured', async () => {
    const result = await processor({
      secrets: { resolve: () => Promise.reject(new Error('missing')) },
    }).deliver(delivery());
    assert.equal(result.statusCode, null);
    assert.match(result.error ?? '', /signing master is not configured/);
  });

  void it('processBatch materializes, claims and records each result', async () => {
    const store = new FixtureStore([
      delivery(),
      delivery({ deliveryId: 'dddddddd-0000-0000-0000-000000000002' }),
    ]);
    const count = await processor({ store }).processBatch();
    assert.equal(count, 2);
    assert.equal(store.materialized, 1);
    assert.equal(store.recorded.length, 2);
    assert.ok(store.recorded.every((entry) => entry.result.status === 'delivered'));
  });
});
