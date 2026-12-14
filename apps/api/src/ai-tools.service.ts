import { randomUUID } from 'node:crypto';
import {
  AI_TOOLS,
  AiToolError,
  aiToolCatalog,
  aiToolGranted,
  describeAiTool,
  parseAiToolInput,
  redactAiToolOutput,
  resolveAiTool,
  simulateAiToolCall,
  type AiToolDefinition,
  type AiToolGrant,
} from '@platform/ai-tools';
import {
  ApprovalRequiredError,
  derivedIdempotencyKey,
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import type { OrderWorkflowService } from '@platform/commerce/order-workflows';
import type { CustomerService } from '@platform/crm';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import { BillingQuotaService } from './billing.service.js';
import type { CampaignsService } from './campaigns.service.js';
import type { MessagingService } from './messaging.service.js';
import type { RecoveryService } from './recovery.service.js';
import type { ReturnsService } from './returns.service.js';
import type { SalesService } from './sales.service.js';
import type { ShippingService } from './shipping.service.js';
import type { TicketsService } from './tickets.service.js';

/**
 * AI typed-tool execution (workstream 8, first increment).
 *
 * A caller (human member, or the AI gateway acting with a member token)
 * proposes a tool; the tool itself executes as the per-tenant AI service
 * identity (subject `ai:<tenantId>`, actorType AI) holding exactly one
 * permission — the granted tool's canonical permission. Three independent
 * gates must all pass before anything runs:
 *   1. caller holds `ai.operators.run` and the tool's canonical permission
 *      (AI can never do what the proposing actor cannot);
 *   2. the tenant has an enabled grant for the exact tool version
 *      (ai.tool_grants, migration 0054 — fail closed by default);
 *   3. the canonical command path itself: CommandExecutor RBAC/OPA, approval
 *      park (202) for HIGH/CRITICAL, idempotency, audit, outbox.
 * Command tools dispatch to the existing domain service methods, so the
 * mutation, event and audit are the canonical ones — no parallel backend and
 * no direct provider action. Read tools run the canonical tenant-scoped read
 * (RLS) and write an audit row. Every completed/parked/dry-run call records
 * one ai.tool.call usage unit and returns a structured trace id; denied or
 * invalid proposals write nothing, mirroring the command path.
 *
 * Tool input is data: strict schema validation rejects unknown fields
 * (tenant/actor/permission/instruction smuggling) before any gate, and the
 * result is schema-checked and redacted per the tool contract before it
 * returns to the model.
 */

export interface AiToolCallRequest {
  toolId: string;
  version?: number | undefined;
  input: unknown;
  dryRun?: boolean | undefined;
}

export interface AiToolCallResult {
  traceId: string;
  toolId: string;
  toolVersion: number;
  commandAction: string;
  outcome: 'completed' | 'dry_run';
  replayed: boolean;
  output?: Record<string, unknown>;
  simulation?: ReturnType<typeof simulateAiToolCall>;
}

export type AiToolUsageOutcome = 'completed' | 'approval_required' | 'dry_run';

export interface AiToolUsageRecord {
  tool: AiToolDefinition;
  outcome: AiToolUsageOutcome;
  resourceId: string;
  traceId: string;
  /** Deterministic per logical call so retries/replays never double-count. */
  idempotencyKey: string;
}

/** Ports so unit tests can fake storage/dispatch without a database. */
export interface AiToolPorts {
  listGrants(context: TenantRequestContext): Promise<AiToolGrant[]>;
  /**
   * Commercial quota gate for ai.tool.call (billing plan). Throws a typed
   * BillingError on a hard stop; the call then never runs and is never
   * metered. Defaults to the shared BillingQuotaService.
   */
  checkQuota(context: TenantRequestContext): Promise<void>;
  recordUsage(context: TenantRequestContext, usage: AiToolUsageRecord): Promise<void>;
  recordReadEvidence(
    context: TenantRequestContext,
    input: {
      tool: AiToolDefinition;
      resourceId: string;
      traceId: string;
      found: boolean;
      usage: AiToolUsageRecord;
    },
  ): Promise<void>;
  dispatchCommand(
    tool: AiToolDefinition,
    aiContext: TenantRequestContext,
    input: Record<string, unknown>,
    idempotencyKey: string,
    approvalId: string | undefined,
  ): Promise<CommandResult<Record<string, unknown>>>;
  /** Canonical tenant-scoped read for read tools; undefined = not found. */
  dispatchRead(
    tool: AiToolDefinition,
    aiContext: TenantRequestContext,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined>;
}

export interface AiToolDomainServices {
  tickets: TicketsService;
  messaging: MessagingService;
  sales: SalesService;
  customers: CustomerService;
  orders: OrderWorkflowService;
  recovery: RecoveryService;
  returns: ReturnsService;
  campaigns: CampaignsService;
  shipping: ShippingService;
}

export class AiToolsService {
  private readonly ports: AiToolPorts;

  public constructor(
    private readonly database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    domain: AiToolDomainServices,
    ports?: Partial<AiToolPorts>,
  ) {
    const quota = new BillingQuotaService(database);
    this.ports = {
      listGrants: ports?.listGrants ?? ((context) => this.listGrantsFromDatabase(context)),
      checkQuota:
        ports?.checkQuota ??
        (async (context) => {
          await quota.check(context, 'ai.tool.call', 1);
        }),
      recordUsage:
        ports?.recordUsage ?? ((context, usage) => this.recordUsageInDatabase(context, usage)),
      recordReadEvidence:
        ports?.recordReadEvidence ??
        ((context, input) => this.recordReadEvidenceInDatabase(context, input)),
      dispatchCommand:
        ports?.dispatchCommand ??
        ((tool, aiContext, input, idempotencyKey, approvalId) =>
          this.dispatchToDomainService(domain, tool, aiContext, input, idempotencyKey, approvalId)),
      dispatchRead:
        ports?.dispatchRead ??
        ((tool, aiContext, input) =>
          this.dispatchReadToDomainService(domain, tool, aiContext, input)),
    };
  }

  /** Permission- and grant-filtered catalog for the calling actor. */
  public async catalog(context: TenantRequestContext) {
    const grants = await this.ports.listGrants(context);
    return { tools: aiToolCatalog({ permissions: context.permissions, grants }) };
  }

  public async describe(context: TenantRequestContext, toolId: string, version?: number) {
    const tool = resolveAiTool(toolId, version);
    if (!context.permissions.includes(tool.permission))
      throw new AiToolError('permission_denied', `${tool.permission} permission is required`);
    const grants = await this.ports.listGrants(context);
    const granted = aiToolGranted(grants, tool);
    if (!granted && !context.permissions.includes('ai.tools.manage'))
      throw new AiToolError(
        'tool_not_granted',
        `Tool ${tool.id}@${String(tool.version)} is not granted to this tenant's AI identity`,
      );
    return describeAiTool(tool, granted);
  }

  public async listGrants(context: TenantRequestContext) {
    const grants = await this.ports.listGrants(context);
    return {
      grants: AI_TOOLS.map((tool) => ({
        toolId: tool.id,
        toolVersion: tool.version,
        enabled: aiToolGranted(grants, tool),
      })),
    };
  }

  /**
   * Grant/revoke one exact tool version. Configuring AI access is HIGH risk:
   * this canonical command parks for second-person approval like every other
   * HIGH command, and the grant row changes only inside its transaction.
   */
  public async setGrant(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: { toolId: string; version?: number | undefined; enabled: boolean },
    approvalId?: string,
  ): Promise<CommandResult<{ toolId: string; toolVersion: number; enabled: boolean }>> {
    const tool = resolveAiTool(input.toolId, input.version);
    return this.commands.execute(
      {
        action: 'ai.tool_grant.set',
        permission: 'ai.tools.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'ai.tool_grant', id: `${tool.id}:v${String(tool.version)}` }),
        event: {
          type: 'ai.tool_grant.changed',
          data: (_commandInput, result) => result,
          dedupeKey: () => `ai.tool_grant.changed:${idempotencyKey.trim()}`,
        },
        audit: { afterState: (_commandInput, result) => result },
        execute: async (transaction) => {
          await sql`insert into ai.tool_grants (
              tenant_id, tool_id, tool_version, enabled, granted_by_user_id
            ) values (
              ${context.tenantId}::uuid, ${tool.id}, ${tool.version}, ${input.enabled},
              ${context.actorId}::uuid
            )
            on conflict (tenant_id, tool_id, tool_version) do update set
              enabled = excluded.enabled,
              granted_by_user_id = excluded.granted_by_user_id`.execute(transaction);
          return { toolId: tool.id, toolVersion: tool.version, enabled: input.enabled };
        },
      },
      {
        context,
        input: { toolId: tool.id, toolVersion: tool.version, enabled: input.enabled },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async execute(
    context: TenantRequestContext,
    request: AiToolCallRequest,
    idempotencyKey: string | undefined,
    approvalId?: string,
  ): Promise<AiToolCallResult> {
    const traceId = randomUUID();
    const tool = resolveAiTool(request.toolId, request.version);
    // Strict validation first: unknown/smuggled fields never reach a gate.
    const input = parseAiToolInput(tool, request.input);
    const rawResourceId = input[tool.resourceInput];
    const resourceId = typeof rawResourceId === 'string' ? rawResourceId : '';

    if (!context.permissions.includes('ai.operators.run'))
      throw new AiToolError('permission_denied', 'ai.operators.run permission is required');
    if (!context.permissions.includes(tool.permission))
      throw new AiToolError('permission_denied', `${tool.permission} permission is required`);

    const grants = await this.ports.listGrants(context);
    if (!aiToolGranted(grants, tool))
      throw new AiToolError(
        'tool_not_granted',
        `Tool ${tool.id}@${String(tool.version)} is not granted to this tenant's AI identity`,
      );

    const aiContext = this.aiServiceContext(context, tool, traceId);

    // Commercial quota gate: every metered call (dry-run included, it
    // writes a usage unit) checks the plan first. A hard stop throws a
    // typed BillingError with a plain message; nothing runs or meters.
    await this.ports.checkQuota(context);

    if (request.dryRun) {
      const simulation = simulateAiToolCall({
        tool,
        rawInput: input,
        permissions: context.permissions,
        grants,
      });
      await this.ports.recordUsage(aiContext, {
        tool,
        outcome: 'dry_run',
        resourceId,
        traceId,
        idempotencyKey: `ai-tool:dry-run:${traceId}`,
      });
      return {
        traceId,
        toolId: tool.id,
        toolVersion: tool.version,
        commandAction: tool.commandAction,
        outcome: 'dry_run',
        replayed: false,
        simulation,
      };
    }

    if (tool.kind === 'read') {
      const found = await this.ports.dispatchRead(tool, aiContext, input);
      await this.ports.recordReadEvidence(aiContext, {
        tool,
        resourceId,
        traceId,
        found: found !== undefined,
        usage: {
          tool,
          outcome: 'completed',
          resourceId,
          traceId,
          idempotencyKey: `ai-tool:read:${traceId}`,
        },
      });
      if (!found) throw new AiToolError('invalid_input', 'Resource was not found in this tenant');
      return {
        traceId,
        toolId: tool.id,
        toolVersion: tool.version,
        commandAction: tool.commandAction,
        outcome: 'completed',
        replayed: false,
        output: redactAiToolOutput(tool, found),
      };
    }

    if (!idempotencyKey || idempotencyKey.trim().length === 0)
      throw new AiToolError(
        'idempotency_key_required',
        'Idempotency-Key header is required for command tools',
      );
    // Derived, bounded, tool-scoped key: the same caller key retried against
    // the same tool replays the stored canonical result; reused against a
    // different tool/input it conflicts in the executor instead of replaying.
    const commandKey = derivedIdempotencyKey(
      `ai-tool:${tool.id}:v${String(tool.version)}`,
      idempotencyKey,
    );
    try {
      const outcome = await this.ports.dispatchCommand(
        tool,
        aiContext,
        input,
        commandKey,
        approvalId,
      );
      // Recorded on completion and on replay alike, under one deterministic
      // usage key (on-conflict do nothing): a retry after a usage-write
      // failure heals metering without double-counting or re-executing.
      await this.ports.recordUsage(aiContext, {
        tool,
        outcome: 'completed',
        resourceId,
        traceId,
        idempotencyKey: `ai-tool:completed:${commandKey}`,
      });
      return {
        traceId,
        toolId: tool.id,
        toolVersion: tool.version,
        commandAction: tool.commandAction,
        outcome: 'completed',
        replayed: outcome.replayed,
        output: redactAiToolOutput(tool, outcome.result),
      };
    } catch (error) {
      if (error instanceof ApprovalRequiredError) {
        // HIGH/CRITICAL park: the executor persisted a digest-bound approval
        // request for the AI identity; nothing executed. Meter the parked
        // call once per logical request, then surface the 202 untouched.
        await this.ports.recordUsage(aiContext, {
          tool,
          outcome: 'approval_required',
          resourceId,
          traceId,
          idempotencyKey: `ai-tool:approval:${commandKey}`,
        });
      }
      throw error;
    }
  }

  /**
   * Per-tenant AI service identity: least privilege (exactly the granted
   * tool's permission), stable subject so approval requests bind to it and
   * only it can execute them after a second person decides.
   */
  private aiServiceContext(
    context: TenantRequestContext,
    tool: AiToolDefinition,
    traceId: string,
  ): TenantRequestContext {
    return {
      tenantId: context.tenantId,
      actorId: null,
      subject: `ai:${context.tenantId}`,
      requestId: `ai-tool:${traceId}`,
      correlationId: context.correlationId,
      actorType: 'AI',
      permissions: [tool.permission],
      ...(context.ipAddress ? { ipAddress: context.ipAddress } : {}),
      ...(context.userAgent ? { userAgent: context.userAgent } : {}),
    };
  }

  /**
   * The one dispatch table: each allowlisted command tool calls the existing
   * domain service method for its canonical command. A tool without a mapping
   * here throws before anything executes.
   */
  private async dispatchToDomainService(
    domain: AiToolDomainServices,
    tool: AiToolDefinition,
    aiContext: TenantRequestContext,
    input: Record<string, unknown>,
    idempotencyKey: string,
    approvalId: string | undefined,
  ): Promise<CommandResult<Record<string, unknown>>> {
    switch (tool.id) {
      case 'ticket.assign':
        return domain.tickets.assign(
          aiContext,
          idempotencyKey,
          String(input.ticketId),
          (input.assigneeId as string | null | undefined) ?? null,
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'ticket.resolve':
        return domain.tickets.setResolution(
          aiContext,
          idempotencyKey,
          String(input.ticketId),
          'RESOLVED',
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'conversation.assign':
        return domain.messaging.assign(
          aiContext,
          idempotencyKey,
          String(input.conversationId),
          String(input.assigneeId),
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'lead.qualify':
        return domain.sales.qualifyLead(
          aiContext,
          idempotencyKey,
          String(input.leadId),
          {
            score: input.score as number,
            grade: input.grade as 'UNKNOWN' | 'COLD' | 'WARM' | 'HOT',
            status: input.status as 'QUALIFYING' | 'QUALIFIED' | 'DISQUALIFIED',
            ...(input.disqualificationReason
              ? { disqualificationReason: input.disqualificationReason as string }
              : {}),
          },
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'ticket.sla_policy.archive':
        return domain.tickets.archiveSlaPolicy(
          aiContext,
          idempotencyKey,
          String(input.slaPolicyId),
          approvalId ?? '',
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'message.send':
        return domain.messaging.send(
          aiContext,
          idempotencyKey,
          String(input.conversationId),
          String(input.body),
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'ticket.reply':
        return domain.tickets.addComment(
          aiContext,
          idempotencyKey,
          String(input.ticketId),
          String(input.body),
          (input.visibility as 'INTERNAL' | 'CUSTOMER_VISIBLE' | undefined) ?? 'INTERNAL',
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'order.confirm':
        return domain.orders.recordConfirmationResponse(aiContext, idempotencyKey, {
          storeId: String(input.storeId),
          orderId: String(input.orderId),
          response: 'CONFIRMED',
        }) as Promise<CommandResult<Record<string, unknown>>>;
      case 'order.cancellation.request':
        return domain.orders.requestCancellation(aiContext, idempotencyKey, {
          storeId: String(input.storeId),
          orderId: String(input.orderId),
          reason: String(input.reason),
        }) as Promise<CommandResult<Record<string, unknown>>>;
      case 'order.cancel':
        return domain.orders.reviewCancellation(
          aiContext,
          idempotencyKey,
          {
            storeId: String(input.storeId),
            orderId: String(input.orderId),
            requestId: String(input.requestId),
            decision: 'APPROVE',
          },
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'recovery.offer.create':
        return domain.recovery.createOffer(
          aiContext,
          idempotencyKey,
          {
            opportunityId: String(input.opportunityId),
            offerType: input.offerType as 'PERCENT' | 'FIXED' | 'FREE_SHIPPING',
            ...(input.percentBasisPoints !== undefined
              ? { percentBasisPoints: input.percentBasisPoints as number }
              : {}),
            ...(input.amountMinor !== undefined
              ? { amountMinor: input.amountMinor as number }
              : {}),
            ...(input.currency !== undefined ? { currency: input.currency as string } : {}),
            ...(input.code !== undefined ? { code: input.code as string } : {}),
            expiresAt: String(input.expiresAt),
          },
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'shipping.label.create':
        return domain.shipping.queueProviderAction(
          aiContext,
          idempotencyKey,
          {
            storeId: String(input.storeId),
            shipmentId: String(input.shipmentId),
            operation: 'CREATE_LABEL',
          },
          approvalId,
        ) as Promise<CommandResult<Record<string, unknown>>>;
      case 'returns.create':
        return domain.returns.createRequest(aiContext, idempotencyKey, {
          storeId: String(input.storeId),
          orderId: String(input.orderId),
          kind: input.kind as 'RETURN' | 'EXCHANGE',
          reasonCode: String(input.reasonCode),
          ...(input.customerNote !== undefined
            ? { customerNote: input.customerNote as string }
            : {}),
          lines: input.lines as {
            orderLineId: string;
            quantity: number;
            exchangeVariantId?: string;
          }[],
        }) as Promise<CommandResult<Record<string, unknown>>>;
      case 'campaign.create_draft':
        return domain.campaigns.createCampaign(aiContext, idempotencyKey, {
          audienceId: String(input.audienceId),
          ...(input.templateId !== undefined ? { templateId: input.templateId as string } : {}),
          name: String(input.name),
          channel: input.channel as 'EMAIL' | 'WHATSAPP' | 'MESSENGER' | 'INSTAGRAM',
          messageBody: String(input.messageBody),
          ...(input.timezone !== undefined ? { timezone: input.timezone as string } : {}),
          ...(input.sendWindowStart !== undefined
            ? { sendWindowStart: input.sendWindowStart as string }
            : {}),
          ...(input.sendWindowEnd !== undefined
            ? { sendWindowEnd: input.sendWindowEnd as string }
            : {}),
          ...(input.batchSize !== undefined ? { batchSize: input.batchSize as number } : {}),
          ...(input.rateLimitPerMinute !== undefined
            ? { rateLimitPerMinute: input.rateLimitPerMinute as number }
            : {}),
          ...(input.attributionWindowHours !== undefined
            ? { attributionWindowHours: input.attributionWindowHours as number }
            : {}),
          ...(input.costPerRecipientMinor !== undefined
            ? { costPerRecipientMinor: input.costPerRecipientMinor as number }
            : {}),
          ...(input.currencyCode !== undefined
            ? { currencyCode: input.currencyCode as string }
            : {}),
        }) as Promise<CommandResult<Record<string, unknown>>>;
      default:
        throw new AiToolError(
          'unknown_tool',
          `Tool "${tool.id}" has no canonical command mapping and was not executed`,
        );
    }
  }

  /** Read dispatch: canonical tenant-scoped reads, projected to the contract. */
  private async dispatchReadToDomainService(
    domain: AiToolDomainServices,
    tool: AiToolDefinition,
    aiContext: TenantRequestContext,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    switch (tool.id) {
      case 'customer.lookup': {
        const detail = await domain.customers.detail(aiContext, String(input.customerId));
        if (!detail) return undefined;
        const primary = detail.contacts.find((contact) => contact.isPrimary) ?? detail.contacts[0];
        return {
          customerId: detail.id,
          displayName: detail.displayName,
          status: detail.status,
          preferredLanguage: detail.preferredLanguage,
          tags: detail.tags.map((tag) => tag.name),
          primaryContactChannel: primary?.channel ?? null,
          primaryContactValue: primary?.value ?? null,
        };
      }
      case 'shipping.tracking.get': {
        const detail = await domain.shipping.getShipment(aiContext, String(input.shipmentId));
        if (!detail) return undefined;
        const shipment = detail.shipment;
        const latest = detail.trackingEvents[0];
        const iso = (value: unknown): string | null =>
          value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null;
        // Projection only: destination, declared value and metadata never
        // reach the model.
        return {
          shipmentId: String(shipment.id),
          status: String(shipment.status),
          trackingNumber: (shipment.tracking_number as string | null) ?? null,
          trackingUrl: (shipment.tracking_url as string | null) ?? null,
          estimatedDeliveryAt: iso(shipment.estimated_delivery_at),
          lastTrackingAt: iso(shipment.last_tracking_at),
          latestEventStatus: latest ? String(latest.normalized_status) : null,
          latestEventAt: latest ? iso(latest.occurred_at) : null,
        };
      }
      default:
        throw new AiToolError(
          'unknown_tool',
          `Tool "${tool.id}" has no canonical read mapping and was not executed`,
        );
    }
  }

  private async listGrantsFromDatabase(context: TenantRequestContext): Promise<AiToolGrant[]> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<{ tool_id: string; tool_version: number; enabled: boolean }>`
        select tool_id, tool_version, enabled from ai.tool_grants`.execute(transaction);
      return result.rows.map((row) => ({
        toolId: row.tool_id,
        toolVersion: row.tool_version,
        enabled: row.enabled,
      }));
    });
  }

  private async recordUsageInDatabase(
    context: TenantRequestContext,
    usage: AiToolUsageRecord,
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await this.insertUsage(transaction, context, usage);
    });
  }

  /** Read evidence: audit row + usage unit in one tenant transaction. */
  private async recordReadEvidenceInDatabase(
    context: TenantRequestContext,
    input: {
      tool: AiToolDefinition;
      resourceId: string;
      traceId: string;
      found: boolean;
      usage: AiToolUsageRecord;
    },
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`insert into platform.audit_log (
          tenant_id, actor_type, actor_id, action, resource_type, resource_id,
          request_id, correlation_id, metadata
        ) values (
          ${context.tenantId}::uuid, 'AI', null, ${input.tool.auditAction},
          ${input.tool.resourceType}, ${input.resourceId}, ${context.requestId},
          ${context.correlationId},
          ${JSON.stringify({
            toolId: input.tool.id,
            toolVersion: input.tool.version,
            traceId: input.traceId,
            found: input.found,
          })}::jsonb
        )`.execute(transaction);
      await this.insertUsage(transaction, context, input.usage);
    });
  }

  private async insertUsage(
    transaction: Parameters<Parameters<typeof withTenantTransaction>[2]>[0],
    context: TenantRequestContext,
    usage: AiToolUsageRecord,
  ): Promise<void> {
    await sql`insert into platform.usage_records (
        tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
        source_type, source_id, resource_type, resource_id, correlation_id,
        causation_id, idempotency_key, bounded_metadata
      ) values (
        ${context.tenantId}::uuid, ${usage.tool.usage.meterKey},
        ${usage.tool.usage.meterVersion}, 1, ${usage.tool.usage.unit}, now(),
        'AI_TOOL', ${usage.traceId}, ${usage.tool.resourceType}, ${usage.resourceId},
        ${context.correlationId}, ${usage.traceId}, ${usage.idempotencyKey},
        ${JSON.stringify({
          tool_id: usage.tool.id,
          tool_version: usage.tool.version,
          outcome: usage.outcome,
          risk: usage.tool.risk,
          kind: usage.tool.kind,
        })}::jsonb
      ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
      transaction,
    );
  }
}
