import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * AI typed-tool platform (workstream 8, first increment).
 *
 * This package is the versioned allowlist: every tool an AI actor may propose
 * is declared here exactly once and maps to exactly one canonical domain
 * command (or, for read tools, one canonical tenant-scoped read). There is no
 * arbitrary HTTP/SQL/shell/provider tool, and a tool id outside this registry
 * cannot execute. The package is pure — registry, schema validation, catalog
 * filtering, output redaction and dry-run simulation. Execution lives in the
 * API service, which runs command tools only through CommandExecutor
 * (RBAC/OPA/approval/idempotency/audit/outbox) as a per-tenant AI service
 * identity holding only the granted tool's permission, mirroring the
 * automation allowlist in @platform/automation.
 *
 * Prompt-injection boundary: tool input is data validated against a strict
 * schema — unknown fields (including smuggled tenant/actor/permission or
 * instruction fields) are rejected, never interpreted. Tenant, actor and
 * permissions always come from the authenticated context and the tenant's
 * tool grants, never from tool input or model output.
 */

export const aiToolRiskSchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type AiToolRisk = z.infer<typeof aiToolRiskSchema>;

export type AiToolKind = 'read' | 'command';

export interface AiToolDefinition {
  /** Stable tool id the model proposes, e.g. `ticket.assign`. */
  id: string;
  /** Immutable contract version; a changed schema ships as a new version. */
  version: number;
  description: string;
  kind: AiToolKind;
  /**
   * The single canonical command this tool maps to. For read tools this is
   * the canonical read action recorded in audit; reads never mutate.
   */
  commandAction: string;
  /** Canonical permission the AI service identity must hold via a grant. */
  permission: string;
  risk: AiToolRisk;
  resourceType: string;
  /** Input field carrying the target resource id. */
  resourceInput: string;
  /**
   * `policy` = HIGH/CRITICAL: execution parks for second-person approval
   * (202) and never runs without a decided approval. `never` is only legal
   * below HIGH.
   */
  approval: 'never' | 'policy';
  /** Command tools require a caller idempotency key; reads are safe. */
  idempotency: 'required' | 'safe-read';
  /** Audit action written for every executed call. */
  auditAction: string;
  /** Canonical usage meter recorded per call (see migration 0054). */
  usage: { meterKey: string; meterVersion: number; unit: string };
  dataSensitivity: 'internal' | 'personal';
  /** Only the per-tenant AI service identity may execute tools. */
  allowedActorTypes: readonly string[];
  timeoutMs: number;
  inputSchema: z.ZodType<Record<string, unknown>>;
  outputSchema: z.ZodType<Record<string, unknown>>;
  /**
   * Output fields (dotted paths) masked before the result reaches the model,
   * e.g. contact values. Declared here so redaction is part of the contract,
   * not a caller afterthought.
   */
  redactedOutputFields: readonly string[];
}

export class AiToolError extends Error {
  public constructor(
    public readonly code:
      | 'unknown_tool'
      | 'unknown_tool_version'
      | 'invalid_input'
      | 'invalid_output'
      | 'permission_denied'
      | 'tool_not_granted'
      | 'idempotency_key_required',
    message: string,
  ) {
    super(message);
    this.name = 'AiToolError';
  }
}

const uuid = z.guid();
const usage = { meterKey: 'ai.tool.call', meterVersion: 1, unit: 'call' } as const;

function tool(definition: AiToolDefinition): AiToolDefinition {
  return definition;
}

/**
 * The safe catalog (increments 1-2). Each command entry mirrors the action,
 * permission and risk of the existing domain command exactly, so an AI
 * invocation is indistinguishable in OPA/approval/idempotency/audit/outbox
 * terms from a human or automation one — only the actor differs. HIGH
 * entries (SLA archive, order cancel review, recovery offer, shipping label)
 * park for second-person approval. Adding a tool means adding its canonical
 * mapping in the API service dispatch too; a proposal can never name a
 * command not listed here. Deliberately excluded: campaign launch/schedule
 * (human HIGH), refunds, and customer notes (no canonical command exists).
 */
export const AI_TOOLS: readonly AiToolDefinition[] = [
  tool({
    id: 'customer.lookup',
    version: 1,
    description:
      'Look up one customer in this tenant by id: name, status, language, tags and primary contact channel. The contact value is redacted.',
    kind: 'read',
    commandAction: 'crm.customer.read',
    permission: 'crm.customers.read',
    risk: 'LOW',
    resourceType: 'customer',
    resourceInput: 'customerId',
    approval: 'never',
    idempotency: 'safe-read',
    auditAction: 'ai.tool.customer.lookup',
    usage,
    dataSensitivity: 'personal',
    allowedActorTypes: ['AI'],
    timeoutMs: 5_000,
    inputSchema: z.object({ customerId: uuid }).strict(),
    outputSchema: z
      .object({
        customerId: uuid,
        displayName: z.string().nullable(),
        status: z.string(),
        preferredLanguage: z.string().nullable(),
        tags: z.array(z.string()),
        primaryContactChannel: z.string().nullable(),
        primaryContactValue: z.string().nullable(),
      })
      .strict(),
    redactedOutputFields: ['primaryContactValue'],
  }),
  tool({
    id: 'ticket.assign',
    version: 1,
    description: 'Assign a support ticket to an active tenant member, or unassign it.',
    kind: 'command',
    commandAction: 'tickets.record.assign',
    permission: 'tickets.assign',
    risk: 'LOW',
    resourceType: 'ticket',
    resourceInput: 'ticketId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'tickets.record.assign',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ ticketId: uuid, assigneeId: uuid.nullable().optional() }).strict(),
    outputSchema: z.object({ ticketId: uuid, assigneeId: uuid.nullable() }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'ticket.resolve',
    version: 1,
    description: 'Mark a support ticket resolved.',
    kind: 'command',
    commandAction: 'tickets.record.resolve',
    permission: 'tickets.close',
    risk: 'MEDIUM',
    resourceType: 'ticket',
    resourceInput: 'ticketId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'tickets.record.resolve',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ ticketId: uuid }).strict(),
    outputSchema: z.object({ ticketId: uuid, status: z.literal('RESOLVED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'conversation.assign',
    version: 1,
    description: 'Assign a customer conversation to an active tenant member.',
    kind: 'command',
    commandAction: 'messaging.conversation.assign',
    permission: 'messaging.conversations.assign',
    risk: 'LOW',
    resourceType: 'messaging.conversation',
    resourceInput: 'conversationId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'messaging.conversation.assign',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ conversationId: uuid, assigneeId: uuid }).strict(),
    outputSchema: z.object({ conversationId: uuid, assigneeId: uuid }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'lead.qualify',
    version: 1,
    description:
      'Record a sales lead qualification: score 0-100, grade and status. A disqualified lead requires a reason.',
    kind: 'command',
    commandAction: 'sales.lead.qualify',
    permission: 'sales.leads.update',
    risk: 'MEDIUM',
    resourceType: 'sales.lead',
    resourceInput: 'leadId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'sales.lead.qualify',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({
        leadId: uuid,
        score: z.number().int().min(0).max(100),
        grade: z.enum(['UNKNOWN', 'COLD', 'WARM', 'HOT']),
        status: z.enum(['QUALIFYING', 'QUALIFIED', 'DISQUALIFIED']),
        disqualificationReason: z.string().trim().min(1).max(1000).optional(),
      })
      .strict()
      .refine((input) => input.status !== 'DISQUALIFIED' || Boolean(input.disqualificationReason), {
        message: 'Disqualified lead requires a reason',
      }) as z.ZodType<Record<string, unknown>>,
    outputSchema: z.object({ leadId: uuid, status: z.string(), score: z.number().int() }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'ticket.sla_policy.archive',
    version: 1,
    description:
      'Archive a ticket SLA policy. High risk: parks for a second person to approve before anything executes.',
    kind: 'command',
    commandAction: 'tickets.sla_policy.archive',
    permission: 'tickets.sla.manage',
    risk: 'HIGH',
    resourceType: 'ticket_sla_policy',
    resourceInput: 'slaPolicyId',
    approval: 'policy',
    idempotency: 'required',
    auditAction: 'tickets.sla_policy.archive',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ slaPolicyId: uuid }).strict(),
    outputSchema: z.object({ slaPolicyId: uuid }).strict(),
    redactedOutputFields: [],
  }),

  tool({
    id: 'message.send',
    version: 1,
    description:
      'Send one reply in an existing customer conversation. The domain command rejects opted-out or suppressed customers; attachments are not supported.',
    kind: 'command',
    commandAction: 'messaging.conversation.reply',
    permission: 'messaging.conversations.reply',
    risk: 'MEDIUM',
    resourceType: 'messaging.conversation',
    resourceInput: 'conversationId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'messaging.conversation.reply',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({ conversationId: uuid, body: z.string().trim().min(1).max(20_000) })
      .strict(),
    outputSchema: z.object({ messageId: uuid, conversationId: uuid }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'ticket.reply',
    version: 1,
    description:
      'Add a comment to a support ticket. Visibility defaults to INTERNAL; CUSTOMER_VISIBLE must be explicit.',
    kind: 'command',
    commandAction: 'tickets.record.comment',
    permission: 'tickets.update',
    risk: 'LOW',
    resourceType: 'ticket',
    resourceInput: 'ticketId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'tickets.record.comment',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({
        ticketId: uuid,
        body: z.string().trim().min(1).max(20_000),
        visibility: z.enum(['INTERNAL', 'CUSTOMER_VISIBLE']).optional(),
      })
      .strict(),
    outputSchema: z.object({ ticketId: uuid, commentId: uuid }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'order.confirm',
    version: 1,
    description: 'Record that the customer confirmed this order (confirmation response CONFIRMED).',
    kind: 'command',
    commandAction: 'commerce.order.confirmation.respond',
    permission: 'commerce.orders.confirm',
    risk: 'MEDIUM',
    resourceType: 'commerce.order',
    resourceInput: 'orderId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'commerce.order.confirmation.respond',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ storeId: uuid, orderId: uuid }).strict(),
    outputSchema: z.object({ orderId: uuid, confirmationState: z.literal('CONFIRMED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'order.cancellation.request',
    version: 1,
    description:
      'Request cancellation of an order with a stated reason. This only opens the request; cancelling needs the HIGH order.cancel review.',
    kind: 'command',
    commandAction: 'commerce.order.cancellation.request',
    permission: 'commerce.orders.cancel',
    risk: 'MEDIUM',
    resourceType: 'commerce.order',
    resourceInput: 'orderId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'commerce.order.cancellation.request',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({ storeId: uuid, orderId: uuid, reason: z.string().trim().min(1).max(4_000) })
      .strict(),
    outputSchema: z.object({ requestId: uuid, state: z.literal('REQUESTED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'order.cancel',
    version: 1,
    description:
      'Approve a pending order-cancellation request, cancelling the order. High risk: parks for a second person to approve.',
    kind: 'command',
    commandAction: 'commerce.order.cancellation.review',
    permission: 'commerce.orders.cancel',
    risk: 'HIGH',
    resourceType: 'commerce.order',
    resourceInput: 'orderId',
    approval: 'policy',
    idempotency: 'required',
    auditAction: 'commerce.order.cancellation.review',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ storeId: uuid, orderId: uuid, requestId: uuid }).strict(),
    outputSchema: z.object({ requestId: uuid, state: z.literal('APPLIED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'recovery.offer.create',
    version: 1,
    description:
      'Create a recovery offer for an eligible opportunity, within the tenant policy caps the domain enforces. High risk: parks for approval.',
    kind: 'command',
    commandAction: 'recovery.offer.create',
    permission: 'recovery.manage',
    risk: 'HIGH',
    resourceType: 'recovery.opportunity',
    resourceInput: 'opportunityId',
    approval: 'policy',
    idempotency: 'required',
    auditAction: 'recovery.offer.create',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({
        opportunityId: uuid,
        offerType: z.enum(['PERCENT', 'FIXED', 'FREE_SHIPPING']),
        percentBasisPoints: z.number().int().min(1).max(10_000).optional(),
        amountMinor: z.number().int().positive().optional(),
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        code: z.string().trim().min(1).max(200).optional(),
        expiresAt: z.iso.datetime(),
      })
      .strict()
      .refine(
        (input) =>
          input.offerType !== 'PERCENT' ||
          (input.percentBasisPoints !== undefined &&
            input.amountMinor === undefined &&
            input.currency === undefined),
        { message: 'PERCENT offers require percentBasisPoints only' },
      )
      .refine(
        (input) =>
          input.offerType !== 'FIXED' ||
          (input.amountMinor !== undefined &&
            input.currency !== undefined &&
            input.percentBasisPoints === undefined),
        { message: 'FIXED offers require amountMinor and currency only' },
      )
      .refine(
        (input) =>
          input.offerType !== 'FREE_SHIPPING' ||
          (input.percentBasisPoints === undefined &&
            input.amountMinor === undefined &&
            input.currency === undefined),
        { message: 'FREE_SHIPPING offers carry no amount' },
      ) as z.ZodType<Record<string, unknown>>,
    outputSchema: z.object({ offerId: uuid, status: z.literal('ACTIVE') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'shipping.tracking.get',
    version: 1,
    description:
      'Read one shipment tracking state: status, tracking number/link, estimate and latest event. Destination address is never returned.',
    kind: 'read',
    commandAction: 'shipping.tracking.read',
    permission: 'shipping.shipments.read',
    risk: 'LOW',
    resourceType: 'shipping.shipment',
    resourceInput: 'shipmentId',
    approval: 'never',
    idempotency: 'safe-read',
    auditAction: 'ai.tool.shipping.tracking.get',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 5_000,
    inputSchema: z.object({ shipmentId: uuid }).strict(),
    outputSchema: z
      .object({
        shipmentId: uuid,
        status: z.string(),
        trackingNumber: z.string().nullable(),
        trackingUrl: z.string().nullable(),
        estimatedDeliveryAt: z.string().nullable(),
        lastTrackingAt: z.string().nullable(),
        latestEventStatus: z.string().nullable(),
        latestEventAt: z.string().nullable(),
      })
      .strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'shipping.label.create',
    version: 1,
    description:
      'Queue carrier label creation for a shipment through the canonical provider-action command. High risk: parks for approval; never calls the carrier directly.',
    kind: 'command',
    commandAction: 'shipping.shipment.provider.create_label',
    permission: 'shipping.provider.execute',
    risk: 'HIGH',
    resourceType: 'shipping.shipment',
    resourceInput: 'shipmentId',
    approval: 'policy',
    idempotency: 'required',
    auditAction: 'shipping.shipment.provider.create_label',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z.object({ storeId: uuid, shipmentId: uuid }).strict(),
    outputSchema: z.object({ providerActionId: uuid, state: z.literal('QUEUED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'returns.create',
    version: 1,
    description:
      'Create a return/exchange request for a confirmed order. Policy window and quantities are enforced by the domain; approval/refund stay human.',
    kind: 'command',
    commandAction: 'returns.request.create',
    permission: 'returns.create',
    risk: 'MEDIUM',
    resourceType: 'commerce.order',
    resourceInput: 'orderId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'returns.request.create',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({
        storeId: uuid,
        orderId: uuid,
        kind: z.enum(['RETURN', 'EXCHANGE']),
        reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
        customerNote: z.string().trim().max(4_000).optional(),
        lines: z
          .array(
            z
              .object({
                orderLineId: uuid,
                quantity: z.number().int().min(1).max(1_000_000),
                exchangeVariantId: uuid.optional(),
              })
              .strict(),
          )
          .min(1)
          .max(500),
      })
      .strict(),
    outputSchema: z.object({ requestId: uuid, status: z.literal('REQUESTED') }).strict(),
    redactedOutputFields: [],
  }),
  tool({
    id: 'campaign.create_draft',
    version: 1,
    description:
      'Create a campaign DRAFT for an existing audience. Scheduling/launching is not a tool: a human launches.',
    kind: 'command',
    commandAction: 'campaigns.campaign.create',
    permission: 'campaigns.create',
    risk: 'MEDIUM',
    resourceType: 'campaigns.audience',
    resourceInput: 'audienceId',
    approval: 'never',
    idempotency: 'required',
    auditAction: 'campaigns.campaign.create',
    usage,
    dataSensitivity: 'internal',
    allowedActorTypes: ['AI'],
    timeoutMs: 10_000,
    inputSchema: z
      .object({
        audienceId: uuid,
        templateId: uuid.optional(),
        name: z.string().trim().min(1).max(240),
        channel: z.enum(['EMAIL', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM']),
        messageBody: z.string().trim().min(1).max(20_000),
        timezone: z.string().trim().min(1).max(100).optional(),
        sendWindowStart: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
          .optional(),
        sendWindowEnd: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
          .optional(),
        batchSize: z.number().int().min(1).max(10_000).optional(),
        rateLimitPerMinute: z.number().int().min(1).max(100_000).optional(),
        attributionWindowHours: z.number().int().min(1).max(2_160).optional(),
        costPerRecipientMinor: z.number().int().min(0).optional(),
        currencyCode: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
      })
      .strict(),
    outputSchema: z.object({ campaignId: uuid, status: z.literal('DRAFT') }).strict(),
    redactedOutputFields: [],
  }),
] as const;

const DOTTED_SEGMENT = /^[a-z][a-z0-9_]*$/;
function isDottedId(value: string): boolean {
  const segments = value.split('.');
  return segments.length >= 2 && segments.every((segment) => DOTTED_SEGMENT.test(segment));
}

/**
 * Registry contract validation, run at module load for AI_TOOLS and usable in
 * tests for candidate registries. Fails closed: a tool that could bypass
 * approval, metering, audit or redaction declarations never registers.
 */
export function validateAiToolRegistry(tools: readonly AiToolDefinition[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of tools) {
    const key = `${entry.id}@${String(entry.version)}`;
    if (!isDottedId(entry.id)) errors.push(`${key}: tool id is not a dotted lowercase id`);
    if (!Number.isInteger(entry.version) || entry.version < 1)
      errors.push(`${key}: version must be a positive integer`);
    if (seen.has(key)) errors.push(`${key}: duplicate tool id and version`);
    seen.add(key);
    if (!isDottedId(entry.permission))
      errors.push(`${key}: permission is not a dotted lowercase permission`);
    if (!isDottedId(entry.commandAction))
      errors.push(`${key}: commandAction must name one canonical command`);
    if ((entry.risk === 'HIGH' || entry.risk === 'CRITICAL') && entry.approval !== 'policy')
      errors.push(`${key}: HIGH/CRITICAL tools must require policy approval`);
    if (entry.kind === 'read' && entry.risk !== 'LOW')
      errors.push(`${key}: read tools must be LOW risk`);
    if (entry.kind === 'read' && entry.idempotency !== 'safe-read')
      errors.push(`${key}: read tools must declare safe-read idempotency`);
    if (entry.kind === 'command' && entry.idempotency !== 'required')
      errors.push(`${key}: command tools must require an idempotency key`);
    if (!entry.auditAction) errors.push(`${key}: audit action is required`);
    if (!entry.usage.meterKey || entry.usage.meterVersion < 1 || !entry.usage.unit)
      errors.push(`${key}: usage meter contract is required`);
    if (entry.timeoutMs < 100 || entry.timeoutMs > 60_000)
      errors.push(`${key}: timeoutMs must be between 100 and 60000`);
    if (entry.allowedActorTypes.length !== 1 || entry.allowedActorTypes[0] !== 'AI')
      errors.push(`${key}: only the AI service identity may execute tools`);
    const inputKeys = schemaKeys(entry.inputSchema);
    if (inputKeys && !inputKeys.includes(entry.resourceInput))
      errors.push(`${key}: resourceInput ${entry.resourceInput} is not an input field`);
    const outputKeys = schemaKeys(entry.outputSchema);
    for (const field of entry.redactedOutputFields) {
      const root = field.split('.')[0] ?? field;
      if (outputKeys && !outputKeys.includes(root))
        errors.push(`${key}: redacted output field ${field} is not an output field`);
    }
    if (entry.dataSensitivity === 'personal' && entry.redactedOutputFields.length === 0)
      errors.push(`${key}: personal-data tools must declare redacted output fields`);
  }
  return errors;
}

function schemaKeys(schema: z.ZodType<Record<string, unknown>>): string[] | undefined {
  const shape = (schema as { shape?: Record<string, unknown> }).shape;
  return shape ? Object.keys(shape) : undefined;
}

const registryErrors = validateAiToolRegistry(AI_TOOLS);
if (registryErrors.length > 0)
  throw new Error(`AI tool registry is invalid: ${registryErrors.join('; ')}`);

/** Resolves a proposed tool; unknown ids/versions are rejected, never guessed. */
export function resolveAiTool(id: string, version?: number): AiToolDefinition {
  const candidates = AI_TOOLS.filter((entry) => entry.id === id);
  if (candidates.length === 0)
    throw new AiToolError('unknown_tool', `Tool "${id}" is not in the allowlisted catalog`);
  if (version === undefined)
    return candidates.reduce((latest, entry) => (entry.version > latest.version ? entry : latest));
  const match = candidates.find((entry) => entry.version === version);
  if (!match)
    throw new AiToolError(
      'unknown_tool_version',
      `Tool "${id}" has no version ${String(version)} in the allowlisted catalog`,
    );
  return match;
}

/**
 * Strict input validation. Unknown fields — including tenant, actor,
 * permission or instruction fields a prompt injection might smuggle — fail
 * here and are never interpreted.
 */
export function parseAiToolInput(
  toolDefinition: AiToolDefinition,
  raw: unknown,
): Record<string, unknown> {
  const parsed = toolDefinition.inputSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ');
    throw new AiToolError(
      'invalid_input',
      `Invalid input for tool ${toolDefinition.id}@${String(toolDefinition.version)}: ${detail}`,
    );
  }
  return parsed.data;
}

/** Validates a result against the output contract, then masks declared fields. */
export function redactAiToolOutput(
  toolDefinition: AiToolDefinition,
  raw: unknown,
): Record<string, unknown> {
  const parsed = toolDefinition.outputSchema.safeParse(raw);
  if (!parsed.success)
    throw new AiToolError(
      'invalid_output',
      `Tool ${toolDefinition.id} produced output outside its declared schema`,
    );
  const output = structuredClone(parsed.data);
  for (const field of toolDefinition.redactedOutputFields) maskPath(output, field.split('.'));
  return output;
}

function maskPath(target: Record<string, unknown>, path: string[]): void {
  const [head, ...rest] = path;
  if (!head || !Object.hasOwn(target, head)) return;
  const current: unknown = Reflect.get(target, head);
  if (rest.length === 0) {
    if (current !== null && current !== undefined) Reflect.set(target, head, '[REDACTED]');
    return;
  }
  const nested = current;
  if (Array.isArray(nested)) {
    for (const item of nested)
      if (typeof item === 'object' && item !== null)
        maskPath(item as Record<string, unknown>, rest);
  } else if (typeof nested === 'object' && nested !== null) {
    maskPath(nested as Record<string, unknown>, rest);
  }
}

/** One tenant's grant of one exact tool version to its AI service identity. */
export interface AiToolGrant {
  toolId: string;
  toolVersion: number;
  enabled: boolean;
}

export function aiToolGranted(
  grants: readonly AiToolGrant[],
  toolDefinition: AiToolDefinition,
): boolean {
  return grants.some(
    (grant) =>
      grant.toolId === toolDefinition.id &&
      grant.toolVersion === toolDefinition.version &&
      grant.enabled,
  );
}

export interface AiToolCatalogEntry {
  id: string;
  version: number;
  description: string;
  kind: AiToolKind;
  commandAction: string;
  permission: string;
  risk: AiToolRisk;
  resourceType: string;
  approval: 'never' | 'policy';
  idempotency: 'required' | 'safe-read';
  dataSensitivity: 'internal' | 'personal';
  timeoutMs: number;
  redactedOutputFields: readonly string[];
  granted: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export function describeAiTool(
  toolDefinition: AiToolDefinition,
  granted: boolean,
): AiToolCatalogEntry {
  return {
    id: toolDefinition.id,
    version: toolDefinition.version,
    description: toolDefinition.description,
    kind: toolDefinition.kind,
    commandAction: toolDefinition.commandAction,
    permission: toolDefinition.permission,
    risk: toolDefinition.risk,
    resourceType: toolDefinition.resourceType,
    approval: toolDefinition.approval,
    idempotency: toolDefinition.idempotency,
    dataSensitivity: toolDefinition.dataSensitivity,
    timeoutMs: toolDefinition.timeoutMs,
    redactedOutputFields: toolDefinition.redactedOutputFields,
    granted,
    inputSchema: z.toJSONSchema(toolDefinition.inputSchema) as Record<string, unknown>,
    outputSchema: z.toJSONSchema(toolDefinition.outputSchema) as Record<string, unknown>,
  };
}

/**
 * Permission-filtered catalog: an actor only sees tools whose canonical
 * permission they hold. Granted-only unless the actor may manage tool access
 * (so an admin can see what could be granted, flagged `granted: false`).
 */
export function aiToolCatalog(input: {
  permissions: readonly string[];
  grants: readonly AiToolGrant[];
}): AiToolCatalogEntry[] {
  const canManage = input.permissions.includes('ai.tools.manage');
  return AI_TOOLS.filter((entry) => input.permissions.includes(entry.permission))
    .map((entry) => describeAiTool(entry, aiToolGranted(input.grants, entry)))
    .filter((entry) => canManage || entry.granted);
}

export interface AiToolSimulation {
  simulation: true;
  sideEffects: 'none';
  toolId: string;
  toolVersion: number;
  kind: AiToolKind;
  /** Canonical command execution would run; reads name their read action. */
  commandAction: string;
  permission: string;
  risk: AiToolRisk;
  resource: { type: string; id: string };
  approvalRequired: boolean;
  granted: boolean;
  permissionHeld: boolean;
  canExecute: boolean;
  blockedReasons: string[];
  /** Digest of tool + validated input + gates; same call, same digest. */
  traceDigest: string;
  summary: string;
}

/**
 * Dry-run, reusing the simulation semantics of the configuration/automation
 * simulators: same validation and gates as execution, zero domain writes,
 * deterministic trace. It never calls a canonical command.
 */
export function simulateAiToolCall(input: {
  tool: AiToolDefinition;
  rawInput: unknown;
  permissions: readonly string[];
  grants: readonly AiToolGrant[];
}): AiToolSimulation {
  const validated = parseAiToolInput(input.tool, input.rawInput);
  const granted = aiToolGranted(input.grants, input.tool);
  const permissionHeld = input.permissions.includes(input.tool.permission);
  const approvalRequired = input.tool.approval === 'policy';
  const blockedReasons: string[] = [];
  if (!permissionHeld) blockedReasons.push(`Missing permission ${input.tool.permission}`);
  if (!granted)
    blockedReasons.push(
      `Tool ${input.tool.id}@${String(input.tool.version)} is not granted to this tenant's AI identity`,
    );
  const rawResourceId = validated[input.tool.resourceInput];
  const resourceId = typeof rawResourceId === 'string' ? rawResourceId : '';
  const traceDigest = createHash('sha256')
    .update(
      JSON.stringify({
        tool: `${input.tool.id}@${String(input.tool.version)}`,
        input: validated,
        granted,
        permissionHeld,
        approvalRequired,
      }),
    )
    .digest('hex');
  return {
    simulation: true,
    sideEffects: 'none',
    toolId: input.tool.id,
    toolVersion: input.tool.version,
    kind: input.tool.kind,
    commandAction: input.tool.commandAction,
    permission: input.tool.permission,
    risk: input.tool.risk,
    resource: { type: input.tool.resourceType, id: resourceId },
    approvalRequired,
    granted,
    permissionHeld,
    canExecute: blockedReasons.length === 0,
    blockedReasons,
    traceDigest,
    summary:
      blockedReasons.length > 0
        ? `Would not execute: ${blockedReasons.join('; ')}`
        : approvalRequired
          ? `Would park for second-person approval before ${input.tool.commandAction} executes`
          : `Would execute ${input.tool.commandAction} through the canonical command path`,
  };
}
