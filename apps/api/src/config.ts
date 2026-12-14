import { z } from 'zod';

const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

/**
 * Explicit CORS origin allowlist. Comma-separated absolute origins
 * (scheme + host + optional port, no path). Empty/unset means no browser
 * origin is allowed, which is the production default: the web app calls the
 * API server-side and needs no CORS grant.
 */
const corsAllowedOrigins = z
  .string()
  .optional()
  .transform((value, context) => {
    if (!value || value.trim() === '') return [] as readonly string[];
    const origins: string[] = [];
    for (const entry of value.split(',')) {
      const origin = entry.trim();
      let url: URL;
      try {
        url = new URL(origin);
      } catch {
        context.addIssue({ code: 'custom', message: `Invalid CORS origin: ${origin}` });
        return z.NEVER;
      }
      if (
        (url.protocol !== 'https:' && url.protocol !== 'http:') ||
        url.origin !== origin ||
        url.username !== '' ||
        url.password !== ''
      ) {
        context.addIssue({
          code: 'custom',
          message: `CORS origin must be a bare http(s) origin without path or credentials: ${origin}`,
        });
        return z.NEVER;
      }
      origins.push(origin);
    }
    return origins as readonly string[];
  });

/**
 * Plaintext HTTP is acceptable in production only to internal endpoints
 * (loopback, single-label container/service names, .local/.internal, or
 * private/loopback IPs) that never leave the deployment network. A public
 * http:// OPA/Keycloak/gateway endpoint would expose policy decisions,
 * JWKS trust and service tokens to network attackers.
 */
export function isInternalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!host.includes('.') && !host.includes(':')) return true; // container/service name
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8'))
    return host.includes(':');
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return false;
}

function isPublicPlaintextUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && !isInternalHostname(url.hostname);
  } catch {
    return false;
  }
}

const environmentSchema = z
  .object({
    // Required with no default: a deploy that forgets APP_ENV must fail to
    // boot, never silently fall back to development (which can enable
    // known-secret development connector fixtures).
    APP_ENV: z.enum(['development', 'test', 'production']),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_URL: z.url(),
    OPA_URL: z.url(),
    KEYCLOAK_ISSUER: z.url(),
    KEYCLOAK_JWKS_URL: z.url(),
    KEYCLOAK_CLIENT_ID: z.string().min(1),
    ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: booleanFlag,
    // Real WhatsApp Cloud API adapter (workstream 7). Registers only when
    // explicitly configured; per-connection credentials resolve through
    // secret:// references at provider-call time. Staging certification with
    // real Meta credentials is still owed — enabling this flag alone is not
    // a production-readiness claim.
    ENABLE_WHATSAPP_CLOUD_API_CONNECTOR: booleanFlag,
    // Real Instagram Messaging / Messenger Platform adapters (workstream 7,
    // second increment); same flag-gated, secret://-only contract.
    ENABLE_INSTAGRAM_MESSAGING_CONNECTOR: booleanFlag,
    ENABLE_MESSENGER_PLATFORM_CONNECTOR: booleanFlag,
    // Real Email / Web Chat / generic API adapters (workstream 7, third
    // increment); same flag-gated, secret://-only contract. The Email
    // provider API origin is operator-controlled, never a tenant setting,
    // and is required when the Email flag is on (refined below).
    ENABLE_EMAIL_CONNECTOR: booleanFlag,
    EMAIL_PROVIDER_API_BASE_URL: z.url().optional(),
    ENABLE_WEB_CHAT_CONNECTOR: booleanFlag,
    ENABLE_GENERIC_API_CONNECTOR: booleanFlag,
    // Real Shopify / WooCommerce commerce adapters (workstream 7, fourth
    // increment); same flag-gated, secret://-only contract.
    ENABLE_SHOPIFY_CONNECTOR: booleanFlag,
    ENABLE_WOOCOMMERCE_CONNECTOR: booleanFlag,
    // Real generic carrier / payment adapters (workstream 7, fifth
    // increment); same flag-gated, secret://-only contract. Provider
    // origins are operator-controlled and required with each flag.
    ENABLE_CARRIER_CONNECTOR: booleanFlag,
    CARRIER_PROVIDER_API_BASE_URL: z.url().optional(),
    ENABLE_PAYMENT_CONNECTOR: booleanFlag,
    PAYMENT_PROVIDER_API_BASE_URL: z.url().optional(),
    // Deterministic labelled fake embedder for knowledge/RAG development and
    // evaluation only (workstream 10). With it off and no real embedding
    // provider configured, retrieval is keyword-only and says so. Refused in
    // production below; never a substitute for provider proof.
    ENABLE_FAKE_EMBEDDER: booleanFlag,
    // AI gateway (workstream 9) for operator runs (workstream 11). Unset =
    // operators fail closed with a provider-unavailable handover; no model
    // key is ever read by the API itself. The token is the gateway service
    // token, sent only to AI_GATEWAY_URL.
    AI_GATEWAY_URL: z.url().optional(),
    AI_GATEWAY_SERVICE_TOKEN: z.string().min(16).optional(),
    // Deterministic labelled fake operator provider for tests/development
    // only; refused in production below, never provider proof.
    ENABLE_FAKE_OPERATOR_PROVIDER: booleanFlag,
    MEDIA_DRIVER: z.literal('local').default('local'),
    MEDIA_LOCAL_ROOT: z.string().min(1).default('/srv/platform/media'),
    CORS_ALLOWED_ORIGINS: corsAllowedOrigins,
    // Only enable when the API is reachable exclusively through a trusted
    // reverse proxy that sets X-Forwarded-For (the VPS Caddy ingress).
    // Otherwise clients could spoof their rate-limit identity.
    TRUST_PROXY: booleanFlag,
    // In-process fixed-window limits, per API instance (see
    // http-abuse-controls.ts for the documented limits of this stage).
    // Defaults leave headroom for web-app server-side calls aggregating
    // under one source IP; tune per deployment.
    // DB pool size per process (queue item 21, docs/CAPACITY.md). Total
    // connections = replicas x this value for API + worker; keep the sum
    // well under PostgreSQL max_connections. Default preserves the
    // previous hardcoded pool of 10.
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).max(1_000_000).default(6_000),
    RATE_LIMIT_WEBHOOK_PER_MINUTE: z.coerce.number().int().min(1).max(1_000_000).default(300),
    RATE_LIMIT_AUTH_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(60),
    // Observability (queue item 20). LOG_LEVEL drives the shared JSON
    // logger; /metrics needs METRICS_TOKEN (Bearer) or a loopback
    // caller — never public. NATS_URL/TEMPORAL_ADDRESS are optional
    // readiness probes only (the API does not connect to either);
    // WORKER_HEALTH_FILE/BACKUP_MARKER_FILE are shared-volume files the
    // worker/backup job touch, read by the admin panel and /metrics.
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    METRICS_TOKEN: z.string().min(16).optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
    NATS_URL: z.url().optional(),
    TEMPORAL_ADDRESS: z.string().min(1).optional(),
    WORKER_HEALTH_FILE: z.string().min(1).optional(),
    BACKUP_MARKER_FILE: z.string().min(1).optional(),
  })
  .superRefine((config, context) => {
    if (config.APP_ENV === 'production' && config.ENABLE_FAKE_EMBEDDER) {
      context.addIssue({
        code: 'custom',
        path: ['ENABLE_FAKE_EMBEDDER'],
        message:
          'The fake embedder is a deterministic test fixture and must never be enabled when APP_ENV=production',
      });
    }
    if (config.APP_ENV === 'production' && config.ENABLE_FAKE_OPERATOR_PROVIDER) {
      context.addIssue({
        code: 'custom',
        path: ['ENABLE_FAKE_OPERATOR_PROVIDER'],
        message:
          'The fake operator provider is a deterministic test fixture and must never be enabled when APP_ENV=production',
      });
    }
    if (config.APP_ENV === 'production') {
      const plaintextFields = [
        ['OPA_URL', config.OPA_URL],
        ['KEYCLOAK_ISSUER', config.KEYCLOAK_ISSUER],
        ['KEYCLOAK_JWKS_URL', config.KEYCLOAK_JWKS_URL],
        ...(config.AI_GATEWAY_URL ? [['AI_GATEWAY_URL', config.AI_GATEWAY_URL] as const] : []),
        ...(config.OTEL_EXPORTER_OTLP_ENDPOINT
          ? [['OTEL_EXPORTER_OTLP_ENDPOINT', config.OTEL_EXPORTER_OTLP_ENDPOINT] as const]
          : []),
      ] as const;
      for (const [field, value] of plaintextFields) {
        if (isPublicPlaintextUrl(value)) {
          context.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} must use HTTPS in production unless it is an internal endpoint`,
          });
        }
      }
      for (const origin of config.CORS_ALLOWED_ORIGINS) {
        if (isPublicPlaintextUrl(origin)) {
          context.addIssue({
            code: 'custom',
            path: ['CORS_ALLOWED_ORIGINS'],
            message: 'CORS origins must use HTTPS in production unless they are internal',
          });
        }
      }
    }
    for (const [flag, field, value] of [
      [
        'ENABLE_CARRIER_CONNECTOR',
        'CARRIER_PROVIDER_API_BASE_URL',
        config.CARRIER_PROVIDER_API_BASE_URL,
      ],
      [
        'ENABLE_PAYMENT_CONNECTOR',
        'PAYMENT_PROVIDER_API_BASE_URL',
        config.PAYMENT_PROVIDER_API_BASE_URL,
      ],
    ] as const) {
      if (config[flag] && !value) {
        context.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is required when ${flag} is true (operator-controlled provider origin)`,
        });
      }
      if (value) {
        const base = new URL(value);
        const loopback = ['localhost', '127.0.0.1', '::1'].includes(base.hostname);
        if (base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) {
          context.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} must use HTTPS (loopback HTTP only for local testing)`,
          });
        }
      }
    }
    if (config.ENABLE_EMAIL_CONNECTOR && !config.EMAIL_PROVIDER_API_BASE_URL) {
      context.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER_API_BASE_URL'],
        message:
          'EMAIL_PROVIDER_API_BASE_URL is required when ENABLE_EMAIL_CONNECTOR is true (operator-controlled provider origin)',
      });
    }
    if (config.EMAIL_PROVIDER_API_BASE_URL) {
      const emailBase = new URL(config.EMAIL_PROVIDER_API_BASE_URL);
      const loopback = ['localhost', '127.0.0.1', '::1'].includes(emailBase.hostname);
      if (emailBase.protocol !== 'https:' && !(loopback && emailBase.protocol === 'http:')) {
        context.addIssue({
          code: 'custom',
          path: ['EMAIL_PROVIDER_API_BASE_URL'],
          message:
            'EMAIL_PROVIDER_API_BASE_URL must use HTTPS (loopback HTTP only for local testing)',
        });
      }
    }
    if (config.APP_ENV === 'production' && config.ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES) {
      context.addIssue({
        code: 'custom',
        path: ['ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES'],
        message:
          'Development connector fixtures use publicly known secrets and must never be enabled when APP_ENV=production',
      });
    }
  });

export type ApiConfig = z.infer<typeof environmentSchema>;

export function loadApiConfig(environment: NodeJS.ProcessEnv = process.env): ApiConfig {
  return environmentSchema.parse({
    ...environment,
    API_PORT: environment.API_PORT ?? environment.PORT,
  });
}
