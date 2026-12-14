import { createHash } from 'node:crypto';
import { z } from 'zod';

export const actorTypeSchema = z.enum(['USER', 'AI', 'SYSTEM', 'SERVICE', 'INTEGRATION']);
export const riskSchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

export const boundedDimensionValueSchema = z.union([
  z.string().max(256),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const boundedDimensionsSchema = z
  .record(z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/), boundedDimensionValueSchema)
  .superRefine((value, ctx) => {
    if (Object.keys(value).length > 32) {
      ctx.addIssue({
        code: 'custom',
        message: 'bounded dimensions may contain at most 32 keys',
      });
    }
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 4096) {
      ctx.addIssue({
        code: 'custom',
        message: 'bounded dimensions may not exceed 4096 bytes',
      });
    }
  });

export type BoundedDimensions = z.infer<typeof boundedDimensionsSchema>;

export const correlationContextSchema = z.object({
  requestId: z.string().min(1).max(300),
  correlationId: z.string().min(1).max(300),
  causationId: z.string().min(1).max(300).optional(),
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  spanId: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
});

export type CorrelationContext = z.infer<typeof correlationContextSchema>;

export const operationalErrorSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/),
  category: z.enum([
    'VALIDATION',
    'AUTHENTICATION',
    'AUTHORIZATION',
    'NOT_FOUND',
    'CONFLICT',
    'PROVIDER',
    'TIMEOUT',
    'TRANSIENT',
    'INTERNAL',
  ]),
  retryable: z.boolean(),
  correlationId: z.string().min(1).max(300),
  resource: z
    .object({
      type: z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
      id: z.string().min(1).max(300),
    })
    .optional(),
  safeDetails: boundedDimensionsSchema.default({}),
});

export type OperationalError = z.infer<typeof operationalErrorSchema>;

export const structuredLogSchema = z.object({
  timestamp: z.iso.datetime(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  event: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  service: z.string().min(1).max(100),
  tenantId: z.guid().optional(),
  requestId: z.string().min(1).max(300),
  correlationId: z.string().min(1).max(300),
  causationId: z.string().min(1).max(300).optional(),
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  spanId: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
  resource: z
    .object({
      type: z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
      id: z.string().min(1).max(300),
    })
    .optional(),
  attributes: boundedDimensionsSchema.default({}),
  error: operationalErrorSchema.optional(),
});

export type StructuredLog = z.infer<typeof structuredLogSchema>;

export function encodeStructuredLog(entry: StructuredLog): string {
  return JSON.stringify(structuredLogSchema.parse(entry));
}

/**
 * Deterministic W3C trace id for a correlation id. A UUID correlation id
 * maps to its own hex (so API, command, outbox and worker all derive the
 * same trace id without a new column on every table); any other bounded
 * correlation string is hashed. Never returns the all-zero invalid id.
 */
export function deriveTraceId(correlationId: string): string {
  const uuidHex = correlationId.replaceAll('-', '').toLowerCase();
  if (/^[0-9a-f]{32}$/u.test(uuidHex) && uuidHex !== '0'.repeat(32)) return uuidHex;
  const digest = createHash('sha256').update(correlationId).digest('hex').slice(0, 32);
  return digest === '0'.repeat(32) ? `${digest.slice(0, 31)}1` : digest;
}

export const eventEnvelopeSchema = z.object({
  id: z.guid(),
  type: z.string().min(3),
  version: z.number().int().positive(),
  tenantId: z.guid(),
  occurredAt: z.iso.datetime(),
  source: z.string().min(1),
  correlationId: z.string().min(1).optional(),
  causationId: z.string().min(1).optional(),
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  actor: z.object({ type: actorTypeSchema, id: z.guid().optional() }),
  resource: z.object({ type: z.string().min(1), id: z.string().min(1) }),
  data: z.record(z.string(), z.unknown()),
});

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

export const meterDefinitionSchema = z.object({
  meterKey: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  version: z.number().int().positive(),
  description: z.string().min(1).max(1000),
  unit: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  aggregationBehavior: z.enum(['SUM', 'COUNT', 'MAX', 'LAST']),
  sourceOfTruth: z.string().min(1).max(300),
  retryCreatesUnit: z.boolean(),
  mayBeBillable: z.boolean(),
  providerCostApplies: z.boolean(),
  allowedDimensions: z.array(z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/)).max(32),
  status: z.enum(['ACTIVE', 'DEPRECATED']),
});

export type MeterDefinition = z.infer<typeof meterDefinitionSchema>;

export const usageRecordSchema = z
  .object({
    id: z.guid(),
    tenantId: z.guid(),
    meterKey: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
    meterVersion: z.number().int().positive(),
    quantity: z.number().positive(),
    unit: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
    occurredAt: z.iso.datetime(),
    sourceType: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
    sourceId: z.string().min(1).max(300),
    resourceType: z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
    resourceId: z.string().min(1).max(300),
    providerKey: z
      .string()
      .regex(/^[a-z][a-z0-9_.-]{0,127}$/)
      .optional(),
    connectionId: z.guid().optional(),
    estimatedCost: z.number().nonnegative().optional(),
    costCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    costState: z.enum(['NONE', 'ESTIMATED', 'FINALIZED']).default('NONE'),
    correlationId: z.string().min(1).max(300),
    causationId: z.string().min(1).max(300).optional(),
    idempotencyKey: z.string().min(1).max(500),
    boundedMetadata: boundedDimensionsSchema.default({}),
  })
  .superRefine((value, ctx) => {
    const hasCost = value.estimatedCost !== undefined || value.costCurrency !== undefined;
    if (hasCost && (value.estimatedCost === undefined || value.costCurrency === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'estimatedCost and costCurrency must be supplied together',
        path: ['estimatedCost'],
      });
    }
    if (!hasCost && value.costState !== 'NONE') {
      ctx.addIssue({
        code: 'custom',
        message: 'costState must be NONE when no cost is present',
        path: ['costState'],
      });
    }
    if (hasCost && value.costState === 'NONE') {
      ctx.addIssue({
        code: 'custom',
        message: 'costState must describe an estimated or finalized cost',
        path: ['costState'],
      });
    }
  });

export type UsageRecord = z.infer<typeof usageRecordSchema>;

export const analyticsEventDimensionsSchema = z.object({
  tenantId: z.guid(),
  eventType: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  eventVersion: z.number().int().positive(),
  occurredAt: z.iso.datetime(),
  resourceType: z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/),
  resourceId: z.string().min(1).max(300),
  correlationId: z.string().min(1).max(300),
  causationId: z.string().min(1).max(300).optional(),
  dimensions: boundedDimensionsSchema.default({}),
});

export type AnalyticsEventDimensions = z.infer<typeof analyticsEventDimensionsSchema>;

export const approvalActionSchema = z.object({
  action: z.string().min(3),
  permission: z.string().min(3),
  risk: riskSchema,
  resource: z.object({
    type: z.string().min(1),
    id: z.string().min(1),
    tenantId: z.guid(),
  }),
  input: z.record(z.string(), z.unknown()),
});

export type ApprovalAction = z.infer<typeof approvalActionSchema>;

/** Maximum nesting accepted anywhere untrusted JSON is canonicalized. */
export const MAX_JSON_DEPTH = 64;

/**
 * Iterative depth check for untrusted JSON-shaped values. Recursive
 * canonicalizers/validators must call this first (or bound their own
 * recursion) so a deeply nested 1 MiB body cannot overflow the stack.
 */
export function jsonDepthExceeds(value: unknown, maxDepth: number = MAX_JSON_DEPTH): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || current.value === null || typeof current.value !== 'object') continue;
    if (current.depth > maxDepth) return true;
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
  return false;
}

function canonicalize(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new Error('Value is nested too deeply');
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalize(entry, depth + 1)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key], depth + 1)}`)
    .join(',')}}`;
}

/**
 * Stable digest prevents an approval from being reused for a changed action.
 * When `requestedBy` is supplied the digest also binds the requester, so two
 * users requesting the identical action hold distinct approval rows (the
 * approval table is unique on tenant+digest+status) and neither can decide
 * or execute the other's request. Production approval creation and
 * consumption always pass the requester; the unbound form remains only for
 * digest-stability checks that do not represent a stored approval.
 */
export function approvalActionDigest(action: ApprovalAction, requestedBy?: string): string {
  const parsed = approvalActionSchema.parse(action);
  return createHash('sha256')
    .update(canonicalize(requestedBy === undefined ? parsed : { ...parsed, requestedBy }))
    .digest('hex');
}

export const connectorManifestSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9-]*$/),
  version: z.string().min(1),
  category: z.enum(['COMMERCE', 'MESSAGING', 'SHIPPING', 'PAYMENT', 'EMAIL', 'GENERIC']),
  capabilities: z.array(z.string()).readonly(),
  credentialSchema: z.record(z.string(), z.unknown()),
  settingsSchema: z.record(z.string(), z.unknown()),
});

export type ConnectorManifest = z.infer<typeof connectorManifestSchema>;
