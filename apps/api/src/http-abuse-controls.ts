import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { API_KEY_RATE_LIMIT_PER_MINUTE } from '@platform/developer';
import { randomUUID } from 'node:crypto';
import type { ApiConfig } from './config.js';

/**
 * Abuse controls for the public API surface: security headers, an explicit
 * CORS allowlist (deny by default), and fixed-window rate limiting.
 *
 * The limiter is intentionally in-process for this stage. Its limits:
 * counters are per API instance (N replicas multiply the effective limit by
 * N), they reset on restart, and client identity is the source IP (or the
 * X-Forwarded-For client when TRUST_PROXY is enabled behind the trusted
 * ingress). Web-app server-side calls aggregate under the web container's IP,
 * so per-IP buckets are effectively platform-wide for that traffic until
 * per-user/per-tenant keys exist. Move counters to Valkey before running
 * multiple API replicas or exposing the API beyond the current
 * single-instance deployment.
 */

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

interface WindowState {
  count: number;
  windowStartedAt: number;
}

const maximumTrackedKeys = 50_000;

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, WindowState>();
  private lastSweepAt = 0;

  public constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  public check(rawKey: string): RateLimitDecision {
    // Bound key length: route-derived segments (webhook connection ids)
    // are attacker-controlled and must not inflate limiter memory.
    const key = rawKey.length > 256 ? rawKey.slice(0, 256) : rawKey;
    const now = this.now();
    let state = this.windows.get(key);
    if (!state || now - state.windowStartedAt >= this.windowMs) {
      if (!state && this.windows.size >= maximumTrackedKeys) {
        // Sweep at most once a second: scanning 50k windows on every new
        // key would itself be the denial of service.
        if (now - this.lastSweepAt >= 1_000) {
          this.lastSweepAt = now;
          this.sweepExpired(now);
        }
        // Still full of live windows: evict oldest-inserted entries so the
        // map stays bounded under key-rotation flooding. An attacker able
        // to mint 50k distinct client identities has already defeated
        // per-IP limiting; unbounded memory is the worse failure.
        while (this.windows.size >= maximumTrackedKeys) {
          const oldest = this.windows.keys().next().value;
          if (oldest === undefined) break;
          this.windows.delete(oldest);
        }
      }
      state = { count: 0, windowStartedAt: now };
      this.windows.set(key, state);
    }
    state.count += 1;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((state.windowStartedAt + this.windowMs - now) / 1_000),
    );
    return {
      allowed: state.count <= this.limit,
      limit: this.limit,
      remaining: Math.max(0, this.limit - state.count),
      retryAfterSeconds,
    };
  }

  public get trackedKeys(): number {
    return this.windows.size;
  }

  private sweepExpired(now: number): void {
    for (const [key, state] of this.windows) {
      if (now - state.windowStartedAt >= this.windowMs) this.windows.delete(key);
    }
  }
}

export type RateLimitBucket = 'global' | 'webhook' | 'auth' | 'api-key';

/**
 * Per-API-key budget (Developer Platform). The bucket key is the key's
 * non-secret prefix plus the client IP, checked before authentication
 * work like the webhook bucket: a leaked key is bounded per source, and
 * spoofing another key's prefix only burns the spoofer's own IP bucket.
 * In-process fixed window, same limits as the other buckets.
 */

const apiKeyBearerPattern = /^Bearer (prn_live_[a-z2-9]{10})_[A-Za-z0-9_-]+$/u;

export function apiKeyRateLimitKey(
  authorization: string | string[] | undefined,
  clientIp: string,
): string | null {
  if (typeof authorization !== 'string') return null;
  const match = apiKeyBearerPattern.exec(authorization);
  return match?.[1] ? `api-key:${match[1]}:${clientIp}` : null;
}

export interface ClassifiedRoute {
  readonly bucket: RateLimitBucket;
  readonly key: string;
}

const webhookPath = /^\/v1\/webhooks\/[^/]+\/([^/]+)$/;
const invitationAcceptPath = /^\/v1\/identity\/invitations\/[^/]+\/accept$/;

/**
 * Webhook ingress is throttled per connection + source IP before any
 * signature work (the onRequest hook runs before body parsing), so signature
 * guessing and payload flooding are bounded per tenant connection while
 * legitimate provider retries only ever see 429 + Retry-After.
 * Organization creation and invitation acceptance get the strictest bucket.
 */
export function classifyRoute(method: string, pathname: string, clientIp: string): ClassifiedRoute {
  if (method === 'POST') {
    const webhook = webhookPath.exec(pathname);
    if (webhook) return { bucket: 'webhook', key: `webhook:${webhook[1] ?? ''}:${clientIp}` };
    if (pathname === '/v1/identity/organizations' || invitationAcceptPath.test(pathname)) {
      return { bucket: 'auth', key: `auth:${clientIp}` };
    }
  }
  return { bucket: 'global', key: `global:${clientIp}` };
}

const correlationIdPattern = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveCorrelationId(value: string | string[] | undefined): string {
  return typeof value === 'string' && correlationIdPattern.test(value) ? value : randomUUID();
}

export type AbuseControlConfig = Pick<
  ApiConfig,
  | 'APP_ENV'
  | 'CORS_ALLOWED_ORIGINS'
  | 'RATE_LIMIT_GLOBAL_PER_MINUTE'
  | 'RATE_LIMIT_WEBHOOK_PER_MINUTE'
  | 'RATE_LIMIT_AUTH_PER_MINUTE'
>;

const corsAllowedMethods = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const corsAllowedHeaders =
  'authorization, content-type, x-correlation-id, x-tenant-id, idempotency-key, x-approval-id, traceparent';

/**
 * Static catalog endpoints whose payload is identical for every tenant
 * and changes only on deploy (queue item 21). They may be cached by the
 * caller's own browser/client for 5 minutes (`private`: never a shared
 * cache, auth still required on every revalidation). Everything else
 * stays `no-store`: tenant data must never sit in a cache.
 */
export const CACHEABLE_CATALOG_PATHS: ReadonlySet<string> = new Set([
  '/v1/analytics/definitions',
  '/v1/automations/catalog',
]);

export function cacheControlFor(method: string, pathname: string): string {
  return method === 'GET' && CACHEABLE_CATALOG_PATHS.has(pathname)
    ? 'private, max-age=300'
    : 'no-store';
}

function applySecurityHeaders(
  reply: FastifyReply,
  appEnv: ApiConfig['APP_ENV'],
  method: string,
  pathname: string,
): void {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('x-frame-options', 'DENY');
  reply.header('referrer-policy', 'no-referrer');
  reply.header('cross-origin-resource-policy', 'same-origin');
  reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  reply.header('cache-control', cacheControlFor(method, pathname));
  if (appEnv === 'production') {
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  }
}

function rejectRateLimited(reply: FastifyReply, decision: RateLimitDecision): void {
  reply
    .header('retry-after', String(decision.retryAfterSeconds))
    .header('x-ratelimit-limit', String(decision.limit))
    .header('x-ratelimit-remaining', '0')
    .code(429)
    .send({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limit exceeded; retry after the Retry-After interval',
    });
}

export function applyAbuseControls(instance: FastifyInstance, config: AbuseControlConfig): void {
  const limiters: Record<RateLimitBucket, FixedWindowRateLimiter> = {
    global: new FixedWindowRateLimiter(config.RATE_LIMIT_GLOBAL_PER_MINUTE),
    webhook: new FixedWindowRateLimiter(config.RATE_LIMIT_WEBHOOK_PER_MINUTE),
    auth: new FixedWindowRateLimiter(config.RATE_LIMIT_AUTH_PER_MINUTE),
    'api-key': new FixedWindowRateLimiter(API_KEY_RATE_LIMIT_PER_MINUTE),
  };
  const allowedOrigins = new Set(config.CORS_ALLOWED_ORIGINS);

  instance.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done) => {
    reply.header('x-correlation-id', resolveCorrelationId(request.headers['x-correlation-id']));
    applySecurityHeaders(reply, config.APP_ENV, request.method, request.url.split('?')[0] ?? '');

    const origin = request.headers.origin;
    const originAllowed = typeof origin === 'string' && allowedOrigins.has(origin);
    if (originAllowed) {
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'Origin');
      reply.header('access-control-expose-headers', 'x-correlation-id, retry-after');
    }
    const isPreflight =
      request.method === 'OPTIONS' &&
      typeof request.headers['access-control-request-method'] === 'string';
    if (isPreflight) {
      if (!originAllowed) {
        reply
          .code(403)
          .send({ statusCode: 403, error: 'Forbidden', message: 'Origin not allowed' });
        return;
      }
      reply
        .header('access-control-allow-methods', corsAllowedMethods)
        .header('access-control-allow-headers', corsAllowedHeaders)
        .header('access-control-max-age', '600')
        .code(204)
        .send();
      return;
    }

    const pathname = request.url.split('?')[0] ?? request.url;
    // Health/metrics are probe surfaces with their own access rules
    // (metrics: token or loopback); rate limiting them would blind
    // supervision exactly when the API is under load.
    if (pathname === '/health' || pathname.startsWith('/health/') || pathname === '/metrics') {
      done();
      return;
    }
    const clientIp = request.ip || 'unknown';
    const globalDecision = limiters.global.check(`global:${clientIp}`);
    if (!globalDecision.allowed) {
      rejectRateLimited(reply, globalDecision);
      return;
    }
    const classified = classifyRoute(request.method, pathname, clientIp);
    if (classified.bucket !== 'global') {
      const decision = limiters[classified.bucket].check(classified.key);
      if (!decision.allowed) {
        rejectRateLimited(reply, decision);
        return;
      }
    }
    const apiKeyKey = apiKeyRateLimitKey(request.headers.authorization, clientIp);
    if (apiKeyKey) {
      const decision = limiters['api-key'].check(apiKeyKey);
      if (!decision.allowed) {
        rejectRateLimited(reply, decision);
        return;
      }
    }
    done();
  });
}
