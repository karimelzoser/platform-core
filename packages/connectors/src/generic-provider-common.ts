import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { ConnectorError } from './index.js';
import { fixedTimeEquals, resolveCredentialBundle } from './commerce-common.js';
import type { SecretResolver } from './secret-resolver.js';

/**
 * Shared bounded helpers for the generic carrier/payment adapters
 * (connector increment 5). Both are generic HTTPS provider shapes — no
 * vendor is hard-coded and no vendor SDK is bundled. The provider origin
 * is operator-controlled (env), never a tenant setting, and must be
 * HTTPS (loopback HTTP only for local contract testing). Credentials are
 * a JSON bundle {apiKey, webhookSecret} behind a `secret://` reference,
 * resolved only at provider-call time. Webhooks use the same signed
 * shape as Email/generic API: `t=<unix>,v1=<hex>` HMAC-SHA256 of
 * `<t>.<rawBody>` under the per-connection webhook secret, bounded by a
 * timestamp tolerance (default 300s). A concrete vendor whose API
 * differs needs a thin mapping at this boundary; staging certification
 * against the chosen vendor is still owed.
 */

export const genericProviderCredentialBundleSchema = z
  .object({
    apiKey: z.string().min(1).max(4_096),
    webhookSecret: z.string().min(1).max(4_096),
  })
  .strict();

export type GenericProviderCredentialBundle = z.infer<typeof genericProviderCredentialBundleSchema>;

export const genericProviderAddressSchema = z
  .object({
    name: z.string().trim().min(1).max(300),
    company: z.string().trim().min(1).max(300).optional(),
    line1: z.string().trim().min(1).max(500),
    line2: z.string().trim().min(1).max(500).optional(),
    city: z.string().trim().min(1).max(300),
    region: z.string().trim().min(1).max(300).optional(),
    postalCode: z.string().trim().min(1).max(100).optional(),
    countryCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/u),
    phone: z.string().trim().min(1).max(64).optional(),
    email: z.email().max(500).optional(),
  })
  .strict();

export type GenericProviderAddress = z.infer<typeof genericProviderAddressSchema>;

export const maximumGenericProviderResponseBytes = 1_048_576;
export const maximumGenericProviderActionInputBytes = 65_536;
/** Hard fan-out bound per webhook delivery; beyond it the payload is rejected. */
export const MAXIMUM_GENERIC_PROVIDER_WEBHOOK_FANOUT = 200;

export interface GenericProviderOptions {
  secretResolver: SecretResolver;
  /** Operator-controlled provider API origin. Must be HTTPS (loopback HTTP for tests). */
  providerBaseUrl: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  now?: () => Date;
}

export interface GenericProviderRuntime {
  readonly baseUrl: string;
  readonly now: () => Date;
  resolveBundle(secretReference: string | undefined): Promise<GenericProviderCredentialBundle>;
  request(input: {
    bundle: GenericProviderCredentialBundle;
    method: 'GET' | 'POST';
    path: string;
    idempotencyKey?: string;
    body?: Record<string, unknown>;
  }): Promise<unknown>;
  verifySignedWebhook(input: {
    headerValue: string | null;
    rawBody: Uint8Array;
    secretReference: string | undefined;
    toleranceSeconds: number;
  }): Promise<boolean>;
  fetchAccount(input: {
    secretReference: string;
  }): Promise<{ id?: string | undefined; name?: string | undefined }>;
}

const accountResponseSchema = z.object({
  id: z.string().min(1).max(500).optional(),
  name: z.string().min(1).max(500).optional(),
});

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
}

export function mapGenericProviderError(status: number, retryAfter: string | null): ConnectorError {
  const retryAfterSeconds = parseRetryAfter(retryAfter);
  if (status === 429) return new ConnectorError('RATE_LIMITED', true, retryAfterSeconds);
  if (status === 401 || status === 403) return new ConnectorError('AUTHENTICATION_FAILED', false);
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', true, retryAfterSeconds);
  if (status >= 400) return new ConnectorError('INVALID_REQUEST', false);
  return new ConnectorError('UNKNOWN_PROVIDER_FAILURE', true);
}

/** Deterministic correlation hash sent instead of the raw platform key. */
export function genericProviderIdempotencyHash(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

export function createGenericProviderRuntime(
  options: GenericProviderOptions,
  label: string,
): GenericProviderRuntime {
  const transport = options.fetch ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 15_000;
  const now = options.now ?? (() => new Date());
  const baseUrl = options.providerBaseUrl.replace(/\/+$/u, '');
  const parsedBase = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(loopback && parsedBase.protocol === 'http:')) {
    throw new Error(`${label} provider API base URL must be HTTPS`);
  }
  if (parsedBase.username !== '' || parsedBase.password !== '') {
    throw new Error(`${label} provider API base URL must not carry credentials`);
  }

  async function resolveBundle(
    secretReference: string | undefined,
  ): Promise<GenericProviderCredentialBundle> {
    return resolveCredentialBundle(
      options.secretResolver,
      secretReference,
      genericProviderCredentialBundleSchema,
    );
  }

  async function request(input: {
    bundle: GenericProviderCredentialBundle;
    method: 'GET' | 'POST';
    path: string;
    idempotencyKey?: string;
    body?: Record<string, unknown>;
  }): Promise<unknown> {
    let response: Response;
    try {
      response = await transport(`${baseUrl}${input.path}`, {
        method: input.method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${input.bundle.apiKey}`,
          ...(input.body ? { 'content-type': 'application/json' } : {}),
          ...(input.idempotencyKey ? { 'idempotency-key': input.idempotencyKey } : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    const text = await response.text().catch(() => '');
    if (text.length > maximumGenericProviderResponseBytes) {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
    if (!response.ok) {
      throw mapGenericProviderError(response.status, response.headers.get('retry-after'));
    }
    try {
      return text === '' ? undefined : (JSON.parse(text) as unknown);
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
    }
  }

  return {
    baseUrl,
    now,
    resolveBundle,
    request,

    async verifySignedWebhook({ headerValue, rawBody, secretReference, toleranceSeconds }) {
      if (!headerValue || !secretReference) return false;
      const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/u.exec(headerValue.trim());
      if (!match) return false;
      let bundle: GenericProviderCredentialBundle;
      try {
        bundle = await resolveBundle(secretReference);
      } catch {
        return false;
      }
      const timestamp = Number(match[1]);
      if (Math.abs(Math.floor(now().getTime() / 1_000) - timestamp) > toleranceSeconds) {
        return false;
      }
      const expected = createHmac('sha256', bundle.webhookSecret)
        .update(`${match[1] ?? ''}.`)
        .update(rawBody)
        .digest('hex');
      return fixedTimeEquals(match[2] ?? '', expected);
    },

    async fetchAccount({ secretReference }) {
      const bundle = await resolveBundle(secretReference);
      const decoded = await request({ bundle, method: 'GET', path: '/v1/account' });
      const account = accountResponseSchema.safeParse(decoded);
      if (!account.success) throw new ConnectorError('AUTHENTICATION_FAILED', false);
      return account.data;
    },
  };
}

/** Test/contract helper: sign a webhook body the way the provider shape does. */
export function signGenericProviderWebhook(
  webhookSecret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const signature = createHmac('sha256', webhookSecret)
    .update(`${String(timestampSeconds)}.`)
    .update(rawBody)
    .digest('hex');
  return `t=${String(timestampSeconds)},v1=${signature}`;
}
