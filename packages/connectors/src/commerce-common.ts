import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ConnectorError, commerceSyncCommandSchema } from './index.js';
import type { CommerceSyncCommand } from './index.js';
import { parseSecretReference, type SecretResolver } from './secret-resolver.js';

/** Shared bounded helpers for the real Shopify/WooCommerce adapters. */

export const COMMERCE_SUPPORTED_ACTION_TYPES = [
  'commerce.order.confirm',
  'commerce.order.modify',
  'commerce.order.cancel',
  'commerce.fulfillment.create',
  'commerce.fulfillment.tracking_update',
  'commerce.refund.issue',
] as const;

export const maximumCommerceResponseBytes = 2_097_152;
export const maximumCommerceActionInputBytes = 65_536;
export const commerceSyncPageSize = 50;

export function fixedTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

/** Base64 HMAC-SHA256 of the raw body (Shopify and WooCommerce webhook shape). */
export function verifyBase64Hmac(secret: string, rawBody: Uint8Array, provided: string): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest('base64');
  return fixedTimeEquals(provided.trim(), expected);
}

export function isPrivateLiteralHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host.includes(':')) {
    return (
      host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8')
    );
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export async function resolveCredentialBundle<T>(
  resolver: SecretResolver,
  secretReference: string | undefined,
  schema: z.ZodType<T>,
): Promise<T> {
  if (!secretReference) throw new ConnectorError('AUTHENTICATION_FAILED', false);
  parseSecretReference(secretReference);
  const resolved = await resolver.resolve(secretReference);
  let decoded: unknown;
  try {
    decoded = JSON.parse(resolved.reveal());
  } catch {
    throw new ConnectorError('AUTHENTICATION_FAILED', false);
  }
  const bundle = schema.safeParse(decoded);
  if (!bundle.success) throw new ConnectorError('AUTHENTICATION_FAILED', false);
  return bundle.data;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3_600 ? seconds : undefined;
}

export interface CommerceHttpResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

/**
 * One bounded provider HTTP call. Redirects are refused (a tenant store URL
 * must not bounce credentials to another origin), the response is size
 * capped, and every failure maps to a bounded ConnectorError — raw provider
 * detail never escapes.
 */
export async function commerceRequest(input: {
  transport: typeof fetch;
  timeoutMs: number;
  url: string;
  method: 'GET' | 'POST' | 'PUT';
  headers: Record<string, string>;
  body?: unknown;
}): Promise<CommerceHttpResponse> {
  let response: Response;
  try {
    response = await input.transport(input.url, {
      method: input.method,
      headers: { accept: 'application/json', ...input.headers },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal: AbortSignal.timeout(input.timeoutMs),
      redirect: 'error',
    });
  } catch {
    throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
  }
  const text = await response.text().catch(() => '');
  if (text.length > maximumCommerceResponseBytes) {
    throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
  }
  if (!response.ok) {
    const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));
    if (response.status === 429) throw new ConnectorError('RATE_LIMITED', true, retryAfterSeconds);
    if (response.status === 401 || response.status === 403) {
      throw new ConnectorError('AUTHENTICATION_FAILED', false);
    }
    if (response.status >= 500) {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', true, retryAfterSeconds);
    }
    throw new ConnectorError('INVALID_REQUEST', false);
  }
  let body: unknown;
  try {
    body = text === '' ? undefined : (JSON.parse(text) as unknown);
  } catch {
    throw new ConnectorError('PROVIDER_UNAVAILABLE', true);
  }
  return { status: response.status, headers: response.headers, body };
}

/** Decimal string/number -> integer minor units (2dp). Rejects >2dp/negative. */
export function moneyToMinor(value: unknown): number {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? value.toFixed(2)
      : typeof value === 'string'
        ? value.trim()
        : '';
  const match = /^(\d{1,15})\.(\d{1,2})$/u.exec(text) ?? /^(\d{1,15})$/u.exec(text);
  if (!match) throw new ConnectorError('INVALID_REQUEST', false);
  const minor = BigInt(match[1] ?? '0') * 100n + BigInt((match[2] ?? '').padEnd(2, '0') || '0');
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new ConnectorError('INVALID_REQUEST', false);
  return Number(minor);
}

export function minorToMoney(minor: number): string {
  return `${String(Math.floor(minor / 100))}.${String(minor % 100).padStart(2, '0')}`;
}

export function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

export function externalIdText(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && value.trim() !== '' && value.length <= 500) return value.trim();
  throw new ConnectorError('INVALID_REQUEST', false);
}

export function isoDateTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/**
 * Idempotent sync identity: unchanged external data re-syncs to the same
 * dedupe key; any normalized change produces a new command.
 */
export function commerceCommandDedupeKey(
  provider: CommerceSyncCommand['provider'],
  command: CommerceSyncCommand['command'],
  externalId: string,
  data: unknown,
): string {
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
  return `${provider}:${command}:${externalId}:${hash}`;
}

export const orderActionInputSchema = z
  .object({
    canonicalOrderId: z.guid(),
    externalOrderId: z.string().trim().min(1).max(500),
    patch: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const fulfillmentActionInputSchema = z
  .object({
    canonicalOrderId: z.guid().optional(),
    externalOrderId: z.string().trim().min(1).max(500),
    externalFulfillmentId: z.string().trim().min(1).max(500).optional(),
    locationId: z.string().trim().min(1).max(500).optional(),
    trackingNumber: z.string().trim().min(1).max(200),
    trackingCompany: z.string().trim().min(1).max(200).optional(),
    trackingUrl: z.url().max(2_000).optional(),
    notifyCustomer: z.boolean().default(false),
    lineItems: z
      .array(
        z.object({
          externalLineId: z.string().trim().min(1).max(500),
          quantity: z.number().int().min(1).max(1_000_000),
        }),
      )
      .max(100)
      .optional(),
  })
  .strict();

/** Input queued by the canonical returns refund path (returns.service). */
export const refundActionInputSchema = z
  .object({
    canonicalRefundId: z.guid(),
    returnRequestId: z.guid(),
    canonicalOrderId: z.guid(),
    externalOrderId: z.string().trim().min(1).max(500),
    canonicalPaymentId: z.guid(),
    externalPaymentId: z.string().trim().min(1).max(500).nullable().optional(),
    amountMinor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    currency: z.string().regex(/^[A-Z]{3}$/u),
    reason: z.string().trim().min(1).max(2_000),
  })
  .strict();

export function parseActionInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
  return parsed.data;
}

/** Canonical command parse with bounded failure (never a raw ZodError). */
export function parseCommerceCommand(value: unknown): CommerceSyncCommand {
  const parsed = commerceSyncCommandSchema.safeParse(value);
  if (!parsed.success) throw new ConnectorError('INVALID_REQUEST', false);
  return parsed.data;
}
