import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Developer Platform core (workstream 15, first increment): pure logic for
 * scoped API keys and signed outbound webhooks. Persistence, canonical
 * commands and delivery live in the API/worker; everything security-shaped
 * that can be decided without I/O lives here so it is unit-testable.
 *
 * API keys: `prn_live_<prefix>_<secret>`. Only a per-key salted SHA-256
 * hash is stored; the prefix is a non-secret identifier used for the
 * pre-tenant lookup and for display. The full key is shown once at
 * creation and can never be read back.
 *
 * Webhook signing secrets are derived, never stored: the stored row keeps
 * a random salt plus the secret-reference of the platform signing master
 * (`secret://env/developer/webhook-signing-master`, resolved through the
 * existing secret-resolver pattern at create/delivery time). The shown
 * secret is HMAC(master, tenant:subscription:salt); rotating replaces the
 * salt. A database leak alone therefore yields no usable signing secret,
 * and no raw secret is ever persisted, logged or audited.
 */

export type DeveloperErrorCode =
  | 'invalid_input'
  | 'permission_denied'
  | 'key_not_found'
  | 'subscription_not_found'
  | 'invalid_state'
  | 'signing_not_configured';

export class DeveloperError extends Error {
  public constructor(
    public readonly code: DeveloperErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DeveloperError';
  }
}

/* ------------------------------------------------------------------ */
/* API keys                                                            */
/* ------------------------------------------------------------------ */

export const API_KEY_PREFIX_MARKER = 'prn_live_';
const PREFIX_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const API_KEY_PREFIX_LENGTH = 10;
export const API_KEY_MAX_SCOPES = 40;
export const API_KEY_MAX_LIFETIME_DAYS = 730;
/** Per-key request budget enforced by the API abuse-control hook. */
export const API_KEY_RATE_LIMIT_PER_MINUTE = 600;

/**
 * Permissions an API key may never carry, even if the creator holds them:
 * a key must not mint/revoke keys, manage webhooks, decide approvals,
 * rewrite policy, rotate provider secrets or change billing. This stops a
 * leaked key from escalating itself or approving its own HIGH commands.
 */
export const NON_GRANTABLE_SCOPES: ReadonlySet<string> = new Set([
  'developer.api_keys.manage',
  'developer.webhooks.manage',
  'policy.approvals.decide',
  'policy.rules.manage',
  'integrations.secrets.rotate',
  'billing.manage',
  'organization.members.manage',
  'organization.roles.manage',
  'governance.manage',
  'crm.customers.export',
  'crm.customers.delete',
]);

export interface GeneratedApiKey {
  /** Full key, shown to the creator exactly once. Never stored. */
  readonly key: string;
  /** Non-secret identifier stored for lookup/display, e.g. `prn_live_ab3…`. */
  readonly prefix: string;
  readonly salt: string;
  readonly hash: string;
}

function randomFromAlphabet(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const byte of bytes) out += PREFIX_ALPHABET.charAt(byte % PREFIX_ALPHABET.length);
  return out;
}

export function hashApiKeySecret(salt: string, secret: string): string {
  return createHash('sha256').update(`${salt}:${secret}`).digest('hex');
}

export function generateApiKey(): GeneratedApiKey {
  const prefix = `${API_KEY_PREFIX_MARKER}${randomFromAlphabet(API_KEY_PREFIX_LENGTH)}`;
  const secret = randomBytes(32).toString('base64url');
  const salt = randomBytes(16).toString('hex');
  return { key: `${prefix}_${secret}`, prefix, salt, hash: hashApiKeySecret(salt, secret) };
}

export interface ParsedApiKey {
  readonly prefix: string;
  readonly secret: string;
}

/** Parses a presented key; returns null for anything malformed. */
export function parseApiKey(value: string): ParsedApiKey | null {
  if (!value.startsWith(API_KEY_PREFIX_MARKER)) return null;
  const rest = value.slice(API_KEY_PREFIX_MARKER.length);
  const separator = rest.indexOf('_');
  if (separator !== API_KEY_PREFIX_LENGTH) return null;
  const ident = rest.slice(0, separator);
  const secret = rest.slice(separator + 1);
  if (!/^[a-z2-9]+$/u.test(ident)) return null;
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(secret)) return null;
  return { prefix: `${API_KEY_PREFIX_MARKER}${ident}`, secret };
}

export function isApiKeyToken(value: string): boolean {
  return value.startsWith(API_KEY_PREFIX_MARKER);
}

/** Constant-time verification against the stored salted hash. */
export function verifyApiKeySecret(salt: string, expectedHash: string, secret: string): boolean {
  const actual = Buffer.from(hashApiKeySecret(salt, secret), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length || actual.length === 0) return false;
  return timingSafeEqual(actual, expected);
}

export type ApiKeyState = 'active' | 'revoked' | 'expired';

export function apiKeyState(
  key: { revokedAt: string | null; expiresAt: string | null },
  now: Date,
): ApiKeyState {
  if (key.revokedAt) return 'revoked';
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/**
 * Scope validation: every scope must exist in the permission catalog, be
 * grantable to a key, and already be held by the creator — a key can
 * never widen beyond its creator. Returns the de-duplicated scope list.
 */
export function validateApiKeyScopes(input: {
  scopes: readonly string[];
  catalog: ReadonlySet<string>;
  creatorPermissions: readonly string[];
}): string[] {
  const scopes = [...new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean))];
  if (scopes.length === 0)
    throw new DeveloperError('invalid_input', 'Choose at least one permission for the key.');
  if (scopes.length > API_KEY_MAX_SCOPES)
    throw new DeveloperError(
      'invalid_input',
      `A key can carry at most ${String(API_KEY_MAX_SCOPES)} permissions.`,
    );
  for (const scope of scopes) {
    if (!input.catalog.has(scope))
      throw new DeveloperError('invalid_input', `Unknown permission "${scope}".`);
    if (NON_GRANTABLE_SCOPES.has(scope))
      throw new DeveloperError(
        'invalid_input',
        `Permission "${scope}" can never be given to an API key.`,
      );
    if (!input.creatorPermissions.includes(scope))
      throw new DeveloperError(
        'invalid_input',
        `You cannot give a key the "${scope}" permission because you do not hold it yourself.`,
      );
  }
  return scopes.sort();
}

export function validateApiKeyExpiry(expiresAt: string | null, now: Date): string | null {
  if (expiresAt === null) return null;
  const expiry = new Date(expiresAt);
  if (Number.isNaN(expiry.getTime()))
    throw new DeveloperError('invalid_input', 'Expiry must be a valid date.');
  if (expiry.getTime() <= now.getTime())
    throw new DeveloperError('invalid_input', 'Expiry must be in the future.');
  if (expiry.getTime() - now.getTime() > API_KEY_MAX_LIFETIME_DAYS * 24 * 60 * 60 * 1000)
    throw new DeveloperError(
      'invalid_input',
      `Expiry must be within ${String(API_KEY_MAX_LIFETIME_DAYS)} days.`,
    );
  return expiry.toISOString();
}

export function validateDeveloperName(name: string, label: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 120)
    throw new DeveloperError('invalid_input', `${label} name must be 1-120 characters.`);
  return trimmed;
}

/* ------------------------------------------------------------------ */
/* Outbound webhook event allowlist                                    */
/* ------------------------------------------------------------------ */

/**
 * Canonical outbox event types a tenant may subscribe to. Curated from
 * implemented producers only (docs/EVENT_CATALOG.md); subscribing to
 * anything else is rejected so a subscription can never silently never
 * fire. Developer-platform events themselves are included so tenants can
 * observe key/webhook lifecycle changes.
 */
export const WEBHOOK_EVENT_TYPES: readonly string[] = [
  'crm.customer.created',
  'crm.customer.changed',
  'crm.customer.merged',
  'messaging.message.received',
  'messaging.message.sent',
  'messaging.message.delivery_updated',
  'messaging.conversation.assigned',
  'messaging.conversation.closed',
  'messaging.conversation.reopened',
  'tickets.record.created',
  'tickets.record.updated',
  'tickets.record.resolved',
  'tickets.comment.created',
  'campaigns.campaign.launched',
  'campaigns.campaign.completed',
  'automation.run.completed',
  'automation.run.failed',
  'billing.plan.changed',
  'billing.invoice.generated',
  'billing.invoice.issued',
  'billing.invoice.paid',
  'billing.invoice.void',
  'developer.api_key.created',
  'developer.api_key.revoked',
  'developer.webhook.created',
  'developer.webhook.disabled',
];

const WEBHOOK_EVENT_SET: ReadonlySet<string> = new Set(WEBHOOK_EVENT_TYPES);

export function validateWebhookEventTypes(eventTypes: readonly string[]): string[] {
  const types = [...new Set(eventTypes.map((type) => type.trim()).filter(Boolean))];
  if (types.length === 0)
    throw new DeveloperError('invalid_input', 'Choose at least one event for the webhook.');
  for (const type of types) {
    if (!WEBHOOK_EVENT_SET.has(type))
      throw new DeveloperError('invalid_input', `Event "${type}" cannot be subscribed to.`);
  }
  return types.sort();
}

/* ------------------------------------------------------------------ */
/* SSRF guard for webhook target URLs                                  */
/* ------------------------------------------------------------------ */

const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.intranet', '.home', '.corp', '.lan'];

/** True only for globally routable unicast addresses. */
export function isPublicIpAddress(address: string): boolean {
  const v4 = parseIpv4(address);
  if (v4) return isPublicIpv4(v4);
  const v6 = parseIpv6(address);
  if (v6) return isPublicIpv6(v6);
  return false;
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPublicIpv4(octets: number[]): boolean {
  const [a = 0, b = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return false; // this-host, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT shared space
  if (a === 169 && b === 254) return false; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0) return false; // IETF special registry / TEST-NET-1 via 192.0.2
  if (a === 192 && b === 88) return false; // 6to4 relay anycast (deprecated)
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51) return false; // TEST-NET-2
  if (a === 203 && b === 0) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast + reserved + broadcast
  return true;
}

function parseIpv6(address: string): number[] | null {
  let value = address.toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  // IPv4-mapped tail, e.g. ::ffff:127.0.0.1
  const lastColon = value.lastIndexOf(':');
  if (lastColon !== -1 && value.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(value.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    value = `${value.slice(0, lastColon)}:${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (half === '') return [];
    const groups: number[] = [];
    for (const group of half.split(':')) {
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
      groups.push(Number.parseInt(group, 16));
    }
    return groups;
  };
  const head = parseHalf(halves[0] ?? '');
  const tail = halves.length === 2 ? parseHalf(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

function isPublicIpv6(groups: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const allZero = groups.every((group) => group === 0);
  if (allZero) return false; // unspecified ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1)
    return false; // loopback ::1
  // IPv4-mapped ::ffff:a.b.c.d — judge by the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff)
    return isPublicIpv4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  if ((g0 & 0xfe00) === 0xfc00) return false; // unique-local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g0 & 0xff00) === 0xff00) return false; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x2001 && g1 === 0x0000) return false; // Teredo 2001::/32 (embeds IPv4)
  if (g0 === 0x2001 && g1 === 0x0002) return false; // benchmarking 2001:2::/48
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false; // ORCHIDv2 2001:20::/28
  if (g0 === 0x2002) return false; // 6to4 2002::/16 (embeds IPv4, e.g. 2002:7f00:1::)
  if (g0 === 0x0100 && (g1 & 0xffc0) === 0) return false; // discard-only 100::/64 approx
  if (g0 === 0x0064 && g1 === 0xff9b) return false; // NAT64 well-known prefix
  // Only global unicast 2000::/3 is routable on the public internet.
  if ((g0 & 0xe000) !== 0x2000) return false;
  return true;
}

export interface ValidatedWebhookUrl {
  readonly url: string;
  readonly hostname: string;
  /** True when the host is an IP literal (already range-checked). */
  readonly isIpLiteral: boolean;
}

/**
 * Static URL validation applied at subscription create/update. HTTPS
 * only, no embedded credentials, no fragment, default-or-explicit port
 * 443/8443 only, hostname must be a public DNS name or a public IP
 * literal. DNS names are additionally resolved and range-checked at
 * delivery time (see assertResolvedAddressesPublic) because a name that
 * was public at create time can be rebound later.
 */
export function validateWebhookUrl(raw: string): ValidatedWebhookUrl {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new DeveloperError('invalid_input', 'Webhook URL must be a valid URL.');
  }
  if (parsed.protocol !== 'https:')
    throw new DeveloperError('invalid_input', 'Webhook URL must start with https://.');
  if (parsed.username || parsed.password)
    throw new DeveloperError('invalid_input', 'Webhook URL must not contain credentials.');
  if (parsed.hash)
    throw new DeveloperError('invalid_input', 'Webhook URL must not contain a # fragment.');
  if (parsed.port && parsed.port !== '443' && parsed.port !== '8443')
    throw new DeveloperError('invalid_input', 'Webhook URL port must be 443 or 8443.');
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, '');
  if (!hostname) throw new DeveloperError('invalid_input', 'Webhook URL must have a host.');
  const isIpLiteral = parseIpv4(hostname) !== null || hostname.includes(':');
  if (isIpLiteral) {
    if (!isPublicIpAddress(hostname))
      throw new DeveloperError(
        'invalid_input',
        'Webhook URL must point to a public internet address.',
      );
  } else {
    if (hostname === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => hostname.endsWith(s)))
      throw new DeveloperError(
        'invalid_input',
        'Webhook URL must point to a public internet address.',
      );
    const labels = hostname.split('.');
    const validLabels =
      labels.length >= 2 &&
      labels.every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9-]+$/u.test(label) &&
          !label.startsWith('-') &&
          !label.endsWith('-'),
      );
    if (!validLabels)
      throw new DeveloperError('invalid_input', 'Webhook URL host must be a public domain name.');
  }
  parsed.hostname = hostname;
  return { url: parsed.toString(), hostname, isIpLiteral };
}

/**
 * Delivery-time DNS check: every resolved address must be public, so a
 * name resolving to a mix of public and private addresses (rebinding /
 * split-horizon) is refused outright. Residual risk, documented in
 * docs/DEVELOPER_PLATFORM.md: the HTTP client re-resolves when it
 * connects, so a TTL-0 rebinding race between this check and connect is
 * not fully closed until connection pinning lands.
 */
export function assertResolvedAddressesPublic(
  hostname: string,
  addresses: readonly string[],
): void {
  if (addresses.length === 0)
    throw new DeveloperError('invalid_input', `Webhook host ${hostname} did not resolve.`);
  for (const address of addresses) {
    if (!isPublicIpAddress(address))
      throw new DeveloperError(
        'invalid_input',
        `Webhook host ${hostname} resolves to a non-public address; delivery refused.`,
      );
  }
}

/* ------------------------------------------------------------------ */
/* Webhook signing                                                     */
/* ------------------------------------------------------------------ */

/** Secret-reference of the platform signing master (existing resolver). */
export const WEBHOOK_SIGNING_MASTER_REFERENCE = 'secret://env/developer/webhook-signing-master';
export const WEBHOOK_SIGNATURE_HEADER = 'x-platform-signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'x-platform-timestamp';
export const WEBHOOK_EVENT_HEADER = 'x-platform-event';
export const WEBHOOK_DELIVERY_HEADER = 'x-platform-delivery';

export function generateWebhookSalt(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Derives the per-subscription signing secret shown once to the tenant.
 * Deterministic in (master, tenant, subscription, salt) so the worker
 * can re-derive it at delivery time without any stored secret value.
 */
export function deriveWebhookSecret(input: {
  masterSecret: string;
  tenantId: string;
  subscriptionId: string;
  salt: string;
}): string {
  const digest = createHmac('sha256', input.masterSecret)
    .update(`developer-webhook:${input.tenantId}:${input.subscriptionId}:${input.salt}`)
    .digest('base64url');
  return `whsec_${digest}`;
}

/** Short non-secret fingerprint so tenants can tell secrets apart. */
export function webhookSecretFingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 12);
}

/** Stripe-style header value: `t=<unix>,v1=<hex hmac of "t.body">`. */
export function signWebhookPayload(secret: string, timestampSeconds: number, body: string): string {
  const signature = createHmac('sha256', secret)
    .update(`${String(timestampSeconds)}.${body}`)
    .digest('hex');
  return `t=${String(timestampSeconds)},v1=${signature}`;
}

export function verifyWebhookSignature(input: {
  secret: string;
  header: string;
  body: string;
  nowSeconds: number;
  toleranceSeconds?: number;
}): boolean {
  const tolerance = input.toleranceSeconds ?? 300;
  const parts = new Map<string, string>();
  for (const piece of input.header.split(',')) {
    const eq = piece.indexOf('=');
    if (eq > 0) parts.set(piece.slice(0, eq).trim(), piece.slice(eq + 1).trim());
  }
  const timestamp = Number(parts.get('t'));
  const presented = parts.get('v1');
  if (!Number.isInteger(timestamp) || !presented) return false;
  if (Math.abs(input.nowSeconds - timestamp) > tolerance) return false;
  const expected = createHmac('sha256', input.secret)
    .update(`${String(timestamp)}.${input.body}`)
    .digest('hex');
  const actualBuffer = Buffer.from(presented, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  if (actualBuffer.length !== expectedBuffer.length || actualBuffer.length === 0) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
}

/* ------------------------------------------------------------------ */
/* Delivery retry / disable policy                                     */
/* ------------------------------------------------------------------ */

export const WEBHOOK_MAX_ATTEMPTS = 8;
export const WEBHOOK_DISABLE_AFTER_CONSECUTIVE_FAILURES = 10;
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;

/** Bounded exponential backoff: 1m, 5m, 15m, 1h, 3h, 6h, 12h (cap). */
export function webhookRetryDelaySeconds(attempt: number): number {
  const schedule = [60, 300, 900, 3600, 10800, 21600, 43200];
  return schedule[Math.min(Math.max(attempt - 1, 0), schedule.length - 1)] ?? 43200;
}

export type WebhookDeliveryOutcome = 'delivered' | 'retry' | 'dead';

/** 2xx delivers; 408/429/5xx and network errors retry; other 4xx are dead. */
export function webhookDeliveryOutcome(input: {
  statusCode: number | null;
  attempt: number;
}): WebhookDeliveryOutcome {
  const { statusCode, attempt } = input;
  if (statusCode !== null && statusCode >= 200 && statusCode < 300) return 'delivered';
  const retryable =
    statusCode === null || statusCode === 408 || statusCode === 429 || statusCode >= 500;
  if (!retryable) return 'dead';
  return attempt >= WEBHOOK_MAX_ATTEMPTS ? 'dead' : 'retry';
}

export function shouldDisableSubscription(consecutiveFailures: number): boolean {
  return consecutiveFailures >= WEBHOOK_DISABLE_AFTER_CONSECUTIVE_FAILURES;
}

/* ------------------------------------------------------------------ */
/* Endpoint catalog / OpenAPI                                          */
/* ------------------------------------------------------------------ */

export interface EndpointCatalogEntry {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly permission: string;
  readonly risk: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly summaryEn: string;
  readonly summaryAr: string;
}

/**
 * Curated catalog of the developer surface. Honest coverage: this lists
 * the Developer Platform endpoints plus the catalog itself; the wider
 * tenant API (CRM, commerce, messaging, …) is not yet catalogued here
 * and must not be inferred from this list. See docs/DEVELOPER_PLATFORM.md.
 */
export const DEVELOPER_ENDPOINT_CATALOG: readonly EndpointCatalogEntry[] = [
  {
    method: 'GET',
    path: '/v1/developer/catalog',
    permission: 'developer.api_keys.read',
    risk: 'LOW',
    summaryEn: 'Permissions you may grant, subscribable events and endpoint list',
    summaryAr: 'الصلاحيات المسموحة والأحداث القابلة للاشتراك وقائمة النقاط',
  },
  {
    method: 'GET',
    path: '/v1/developer/openapi.json',
    permission: 'developer.api_keys.read',
    risk: 'LOW',
    summaryEn: 'OpenAPI document for the catalogued developer endpoints',
    summaryAr: 'مستند OpenAPI لنقاط المطوّر الموثّقة',
  },
  {
    method: 'GET',
    path: '/v1/developer/api-keys',
    permission: 'developer.api_keys.read',
    risk: 'LOW',
    summaryEn: 'List API keys (metadata only, never the secret)',
    summaryAr: 'قائمة مفاتيح API (بيانات وصفية فقط، دون السر أبدًا)',
  },
  {
    method: 'POST',
    path: '/v1/developer/api-keys',
    permission: 'developer.api_keys.manage',
    risk: 'HIGH',
    summaryEn: 'Create an API key; needs second-person approval; secret shown once',
    summaryAr: 'إنشاء مفتاح API؛ يحتاج موافقة شخص ثانٍ؛ السر يظهر مرة واحدة',
  },
  {
    method: 'POST',
    path: '/v1/developer/api-keys/{keyId}/revoke',
    permission: 'developer.api_keys.manage',
    risk: 'HIGH',
    summaryEn: 'Revoke an API key; needs second-person approval',
    summaryAr: 'إلغاء مفتاح API؛ يحتاج موافقة شخص ثانٍ',
  },
  {
    method: 'GET',
    path: '/v1/developer/webhooks',
    permission: 'developer.webhooks.read',
    risk: 'LOW',
    summaryEn: 'List outbound webhook subscriptions',
    summaryAr: 'قائمة اشتراكات الويب هوك الصادرة',
  },
  {
    method: 'POST',
    path: '/v1/developer/webhooks',
    permission: 'developer.webhooks.manage',
    risk: 'HIGH',
    summaryEn: 'Create a webhook subscription; signing secret shown once',
    summaryAr: 'إنشاء اشتراك ويب هوك؛ سر التوقيع يظهر مرة واحدة',
  },
  {
    method: 'POST',
    path: '/v1/developer/webhooks/{subscriptionId}/disable',
    permission: 'developer.webhooks.manage',
    risk: 'MEDIUM',
    summaryEn: 'Disable a webhook subscription',
    summaryAr: 'تعطيل اشتراك ويب هوك',
  },
  {
    method: 'POST',
    path: '/v1/developer/webhooks/{subscriptionId}/enable',
    permission: 'developer.webhooks.manage',
    risk: 'MEDIUM',
    summaryEn: 'Re-enable a webhook subscription',
    summaryAr: 'إعادة تفعيل اشتراك ويب هوك',
  },
  {
    method: 'POST',
    path: '/v1/developer/webhooks/{subscriptionId}/rotate-secret',
    permission: 'developer.webhooks.manage',
    risk: 'HIGH',
    summaryEn: 'Rotate the signing secret; new secret shown once',
    summaryAr: 'تدوير سر التوقيع؛ السر الجديد يظهر مرة واحدة',
  },
  {
    method: 'POST',
    path: '/v1/developer/webhooks/{subscriptionId}/test',
    permission: 'developer.webhooks.manage',
    risk: 'MEDIUM',
    summaryEn: 'Send a signed test event to the subscription URL',
    summaryAr: 'إرسال حدث تجريبي موقّع إلى رابط الاشتراك',
  },
  {
    method: 'GET',
    path: '/v1/developer/webhooks/{subscriptionId}/deliveries',
    permission: 'developer.webhooks.read',
    risk: 'LOW',
    summaryEn: 'Delivery log for a subscription (status, code, latency)',
    summaryAr: 'سجل التسليم للاشتراك (الحالة والرمز وزمن الاستجابة)',
  },
];

/** Builds an OpenAPI 3.1 document from the curated catalog. */
export function buildDeveloperOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const entry of DEVELOPER_ENDPOINT_CATALOG) {
    const pathItem = (paths[entry.path] ??= {});
    pathItem[entry.method.toLowerCase()] = {
      summary: entry.summaryEn,
      description:
        `Requires permission ${entry.permission} (risk ${entry.risk}). ` +
        'Authenticate with a Keycloak bearer token plus x-tenant-id, or with a ' +
        'tenant API key as the bearer token. Writes require an Idempotency-Key ' +
        'header (16-200 characters); HIGH writes park for second-person approval ' +
        'and are replayed with x-approval-id once approved.',
      security: [{ bearerAuth: [] }],
      parameters: [
        ...(entry.path.includes('{keyId}')
          ? [
              {
                name: 'keyId',
                in: 'path',
                required: true,
                schema: { type: 'string', format: 'uuid' },
              },
            ]
          : []),
        ...(entry.path.includes('{subscriptionId}')
          ? [
              {
                name: 'subscriptionId',
                in: 'path',
                required: true,
                schema: { type: 'string', format: 'uuid' },
              },
            ]
          : []),
        ...(entry.method === 'POST'
          ? [
              {
                name: 'Idempotency-Key',
                in: 'header',
                required: true,
                schema: { type: 'string', minLength: 16, maxLength: 200 },
              },
            ]
          : []),
      ],
      responses: {
        '200': { description: 'Success' },
        ...(entry.risk === 'HIGH'
          ? {
              '202': {
                description: 'Parked for second-person approval; replay with x-approval-id',
              },
            }
          : {}),
        '400': { description: 'Invalid input' },
        '401': { description: 'Invalid authentication' },
        '403': { description: 'Permission missing' },
        '429': { description: 'Rate limit exceeded; see Retry-After' },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Platform Developer API (catalogued subset)',
      version: '0.1.0',
      description:
        'Curated subset: Developer Platform endpoints only. The wider tenant API ' +
        'is not yet catalogued in OpenAPI; see docs/DEVELOPER_PLATFORM.md for the ' +
        'honest coverage list. Outbound webhooks are signed with ' +
        `${WEBHOOK_SIGNATURE_HEADER}: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">.`,
    },
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Keycloak access token (with x-tenant-id) or tenant API key (prn_live_…)',
        },
      },
    },
  };
}
