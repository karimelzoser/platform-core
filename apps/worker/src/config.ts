import { z } from 'zod';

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
    ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Real WhatsApp Cloud API adapter (workstream 7); see API config note.
    ENABLE_WHATSAPP_CLOUD_API_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Real Instagram Messaging / Messenger Platform adapters (workstream 7).
    ENABLE_INSTAGRAM_MESSAGING_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    ENABLE_MESSENGER_PLATFORM_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Real Email / Web Chat / generic API adapters (workstream 7, third
    // increment); see API config note.
    ENABLE_EMAIL_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    EMAIL_PROVIDER_API_BASE_URL: z.url().optional(),
    ENABLE_WEB_CHAT_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    ENABLE_GENERIC_API_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Real Shopify / WooCommerce commerce adapters (workstream 7, fourth
    // increment); see API config note.
    ENABLE_SHOPIFY_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    ENABLE_WOOCOMMERCE_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Real generic carrier / payment adapters (workstream 7, fifth
    // increment); see API config note.
    ENABLE_CARRIER_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    CARRIER_PROVIDER_API_BASE_URL: z.url().optional(),
    ENABLE_PAYMENT_CONNECTOR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    PAYMENT_PROVIDER_API_BASE_URL: z.url().optional(),
    DATABASE_URL: z.url(),
    NATS_URL: z.url(),
    OPA_URL: z.url().default('http://127.0.0.1:8181'),
    TEMPORAL_ADDRESS: z.string().min(1).optional(),
    TEMPORAL_NAMESPACE: z.string().min(1).default('platform'),
    // DB pool size per process (queue item 21, docs/CAPACITY.md). Total
    // connections = replicas x this value for API + worker; keep the sum
    // well under PostgreSQL max_connections. Default preserves the
    // previous hardcoded pool of 10.
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(3002),
    SLA_EVALUATION_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(10_000),
    // Observability (queue item 20): shared JSON logger level; /metrics
    // on the loopback health server (token required when set);
    // WORKER_HEALTH_FILE is the shared-volume snapshot the API admin
    // panel reads; BACKUP_MARKER_FILE feeds the backup-age gauge.
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    METRICS_TOKEN: z.string().min(16).optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
    WORKER_HEALTH_FILE: z.string().min(1).optional(),
    BACKUP_MARKER_FILE: z.string().min(1).optional(),
  })
  .superRefine((config, context) => {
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
    if (config.APP_ENV === 'production' && isPublicPlaintextUrl(config.OPA_URL)) {
      context.addIssue({
        code: 'custom',
        path: ['OPA_URL'],
        message: 'OPA_URL must use HTTPS in production unless it is an internal endpoint',
      });
    }
    if (config.APP_ENV === 'production' && !config.TEMPORAL_ADDRESS) {
      context.addIssue({
        code: 'custom',
        path: ['TEMPORAL_ADDRESS'],
        message: 'Production worker requires TEMPORAL_ADDRESS for durable Recovery coordination',
      });
    }
  });

export type WorkerConfig = z.infer<typeof environmentSchema>;

export function loadWorkerConfig(environment: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return environmentSchema.parse({
    ...environment,
    WORKER_HEALTH_PORT: environment.WORKER_HEALTH_PORT ?? environment.PORT,
  });
}
