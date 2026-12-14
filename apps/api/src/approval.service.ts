import { randomUUID } from 'node:crypto';
import {
  ApprovalRequestError,
  ApprovalRequestService,
  approvalActorKey,
  type TenantRequestContext,
} from '@platform/command-execution';
import type { ApprovalAction } from '@platform/contracts';
import { sql, withTenantTransaction } from '@platform/database';
import { Injectable } from '@nestjs/common';
import { ConnectorRegistry, type Connector } from '@platform/connectors';
import { z } from 'zod';
import { ApiDatabaseService } from './api-database.service.js';
import type { TicketSlaPolicyInput } from './tickets.service.js';

const mergeRequestSchema = z.object({
  sourceCustomerId: z.guid(),
  targetCustomerId: z.guid(),
  reason: z.string().trim().min(3).max(1_000),
});

const decisionSchema = z.object({ decision: z.enum(['APPROVED', 'REJECTED']) });
const slaPolicyRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']),
  firstResponseMinutes: z.number().int().min(1).max(10080),
  resolutionMinutes: z.number().int().min(1).max(43200),
  escalationMinutes: z.number().int().min(1).max(43200).optional(),
});
const slaPolicyArchiveRequestSchema = z.object({ slaPolicyId: z.guid() });
const providerActionRequestSchema = z.object({
  connectionId: z.guid(),
  actionType: z.string().regex(/^[a-z][a-z0-9_.-]{2,127}$/),
  input: z.record(z.string(), z.unknown()).default({}),
});

export type ApprovedProviderAction = z.infer<typeof providerActionRequestSchema>;

export class ApprovalError extends Error {}

/**
 * Domain-facing approval endpoints. All request/decide persistence lives in
 * the shared ApprovalRequestService (requester-bound digest, self-approval
 * block, decide permission, audit + outbox); this service only validates
 * each domain's input and reads back approved snapshots for execution.
 * Generic HIGH/CRITICAL commands do not need a method here: the
 * CommandExecutor creates the request itself and answers 202.
 */
@Injectable()
export class ApprovalService {
  private readonly approvals: ApprovalRequestService;

  public constructor(
    private readonly database: ApiDatabaseService,
    private readonly connectors?: ConnectorRegistry,
  ) {
    this.approvals = new ApprovalRequestService(database.database);
  }

  public async requestMerge(context: TenantRequestContext, input: unknown) {
    this.require(context, 'crm.customers.merge');
    const request = mergeRequestSchema.parse(input);
    if (request.sourceCustomerId === request.targetCustomerId) {
      throw new ApprovalError('Source and target customers must be different');
    }
    const action: ApprovalAction = {
      action: 'crm.customer.merge',
      permission: 'crm.customers.merge',
      risk: 'HIGH',
      resource: { type: 'crm.customer', id: request.sourceCustomerId, tenantId: context.tenantId },
      input: request,
    };
    const record = await this.approvals.request(context, action);
    return {
      approvalId: record.approvalId,
      status: record.status,
      expiresAt: record.expiresAt,
      actionDigest: record.actionDigest,
    };
  }

  public async requestSlaPolicy(context: TenantRequestContext, input: unknown) {
    this.require(context, 'tickets.sla.manage');
    const request = slaPolicyRequestSchema.parse(input);
    const slaPolicyId = randomUUID();
    const action: ApprovalAction = {
      action: 'tickets.sla_policy.create',
      permission: 'tickets.sla.manage',
      risk: 'HIGH',
      resource: { type: 'ticket_sla_policy', id: slaPolicyId, tenantId: context.tenantId },
      input: request,
    };
    const record = await this.approvals.request(context, action);
    return { approvalId: record.approvalId, status: record.status, expiresAt: record.expiresAt };
  }

  public async requestSlaPolicyArchive(context: TenantRequestContext, input: unknown) {
    this.require(context, 'tickets.sla.manage');
    const request = slaPolicyArchiveRequestSchema.parse(input);
    const action: ApprovalAction = {
      action: 'tickets.sla_policy.archive',
      permission: 'tickets.sla.manage',
      risk: 'HIGH',
      resource: { type: 'ticket_sla_policy', id: request.slaPolicyId, tenantId: context.tenantId },
      input: {},
    };
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const policy = await sql<{ id: string }>`select id from tickets.sla_policies
        where id = ${request.slaPolicyId}::uuid and active`.execute(transaction);
      if (!policy.rows[0]) throw new ApprovalError('Active SLA policy was not found');
      const record = await this.approvals.requestInTransaction(transaction, context, action);
      return { approvalId: record.approvalId, status: record.status, expiresAt: record.expiresAt };
    });
  }

  public async requestProviderAction(context: TenantRequestContext, input: unknown) {
    this.require(context, 'integrations.manage');
    const request = providerActionRequestSchema.parse(input);
    const action: ApprovalAction = {
      action: 'integrations.provider_action.request',
      permission: 'integrations.manage',
      risk: 'HIGH',
      resource: {
        type: 'integration.connection',
        id: request.connectionId,
        tenantId: context.tenantId,
      },
      input: request,
    };
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const connection = await sql<{ id: string; connector_key: string }>`select id, connector_key
        from integrations.connections
        where id = ${request.connectionId}::uuid and status in ('CONNECTED', 'DEGRADED')
        for share`.execute(transaction);
      if (!connection.rows[0]) throw new ApprovalError('Connected integration was not found');
      if (!this.connectors)
        throw new ApprovalError('Connector registry is unavailable for provider action approval');
      const connector = this.connectors.get(connection.rows[0].connector_key);
      if (!supportsProviderAction(connector, request.actionType))
        throw new ApprovalError('Connector does not support this typed provider action');
      const record = await this.approvals.requestInTransaction(transaction, context, action);
      return { approvalId: record.approvalId, status: record.status, expiresAt: record.expiresAt };
    });
  }

  public async list(context: TenantRequestContext) {
    this.require(context, 'policy.approvals.read');
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      // Display names for the inbox, joined only through this tenant's
      // memberships so another tenant's user can never be named here;
      // identity.users RLS applies on top. Null when unknown (the UI then
      // falls back to the id it already had).
      const result = await sql<{
        id: string;
        action: string;
        permission: string;
        risk: string;
        resource_type: string;
        resource_id: string;
        status: string;
        requested_by: string | null;
        decided_by: string | null;
        requested_by_name: string | null;
        decided_by_name: string | null;
        expires_at: Date;
      }>`select approval.id, approval.action, approval.permission, approval.risk,
                 approval.resource_type, approval.resource_id, approval.status,
                 approval.requested_by, approval.decided_by,
                 coalesce(
                   nullif(trim(concat_ws(' ', requester.first_name, requester.last_name)), ''),
                   requester.email
                 ) as requested_by_name,
                 coalesce(
                   nullif(trim(concat_ws(' ', decider.first_name, decider.last_name)), ''),
                   decider.email
                 ) as decided_by_name,
                 approval.expires_at
          from policy.approval_requests approval
          left join identity.memberships requester_membership
            on requester_membership.tenant_id = approval.tenant_id
           and requester_membership.user_id = approval.requested_by
          left join identity.users requester
            on requester.id = requester_membership.user_id
          left join identity.memberships decider_membership
            on decider_membership.tenant_id = approval.tenant_id
           and decider_membership.user_id = approval.decided_by
          left join identity.users decider
            on decider.id = decider_membership.user_id
          order by approval.created_at desc limit 100`.execute(transaction);
      return result.rows;
    });
  }

  public async decide(context: TenantRequestContext, approvalId: string, input: unknown) {
    const decision = decisionSchema.parse(input);
    try {
      const record = await this.approvals.decide(context, approvalId, decision.decision);
      return { id: record.id, status: record.status };
    } catch (error) {
      // Permission failures keep their type so the controller can answer 403.
      if (error instanceof ApprovalRequestError && error.code !== 'permission_denied') {
        throw new ApprovalError(error.message);
      }
      throw error;
    }
  }

  public async executableMerge(context: TenantRequestContext, approvalId: string) {
    this.require(context, 'crm.customers.merge');
    const snapshot = await this.executableSnapshot(context, approvalId, 'crm.customer.merge');
    return mergeRequestSchema.parse(snapshot.input);
  }

  public async executableSlaPolicy(
    context: TenantRequestContext,
    approvalId: string,
  ): Promise<{ slaPolicyId: string; input: TicketSlaPolicyInput }> {
    this.require(context, 'tickets.sla.manage');
    const snapshot = await this.executableSnapshot(
      context,
      approvalId,
      'tickets.sla_policy.create',
    );
    if (snapshot.resource?.type !== 'ticket_sla_policy' || typeof snapshot.resource.id !== 'string')
      throw new ApprovalError('SLA policy approval snapshot is invalid');
    const input = slaPolicyRequestSchema.parse(snapshot.input);
    return {
      slaPolicyId: snapshot.resource.id,
      input: {
        name: input.name,
        priority: input.priority,
        firstResponseMinutes: input.firstResponseMinutes,
        resolutionMinutes: input.resolutionMinutes,
        ...(input.escalationMinutes === undefined
          ? {}
          : { escalationMinutes: input.escalationMinutes }),
      },
    };
  }

  public async executableSlaPolicyArchive(
    context: TenantRequestContext,
    approvalId: string,
  ): Promise<{ slaPolicyId: string }> {
    this.require(context, 'tickets.sla.manage');
    const snapshot = await this.executableSnapshot(
      context,
      approvalId,
      'tickets.sla_policy.archive',
    );
    if (snapshot.resource?.type !== 'ticket_sla_policy')
      throw new ApprovalError('SLA policy archive approval snapshot is invalid');
    return {
      slaPolicyId: slaPolicyArchiveRequestSchema.parse({ slaPolicyId: snapshot.resource.id })
        .slaPolicyId,
    };
  }

  public async executableProviderAction(
    context: TenantRequestContext,
    approvalId: string,
  ): Promise<ApprovedProviderAction> {
    this.require(context, 'integrations.manage');
    const snapshot = await this.executableSnapshot(
      context,
      approvalId,
      'integrations.provider_action.request',
    );
    if (
      snapshot.resource?.type !== 'integration.connection' ||
      typeof snapshot.resource.id !== 'string'
    )
      throw new ApprovalError('Provider action approval snapshot is invalid');
    return providerActionRequestSchema.parse({
      connectionId: snapshot.resource.id,
      ...(typeof snapshot.input === 'object' && snapshot.input !== null ? snapshot.input : {}),
    });
  }

  /**
   * Loads an APPROVED snapshot only for its requester, and never for the
   * decider. The executor re-checks the same binding when consuming the
   * approval; failing here gives a clear error before the command runs.
   */
  private async executableSnapshot(
    context: TenantRequestContext,
    approvalId: string,
    action: string,
  ): Promise<{ input?: unknown; resource?: { id?: unknown; type?: unknown } }> {
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const result = await sql<{
        request_snapshot: unknown;
        status: string;
        requested_by: string | null;
        decided_by: string | null;
        expires_at: Date;
      }>`select request_snapshot, status, requested_by, decided_by, expires_at
        from policy.approval_requests where id = ${approvalId}::uuid and action = ${action}`.execute(
        transaction,
      );
      const approval = result.rows[0];
      if (!approval || approval.status !== 'APPROVED' || approval.expires_at <= new Date())
        throw new ApprovalError('Approval is not executable');
      const actorKey = approvalActorKey(context);
      const snapshot = approval.request_snapshot as {
        input?: unknown;
        resource?: { id?: unknown; type?: unknown };
        requestedBy?: unknown;
      };
      const requestedBy =
        approval.requested_by ??
        (typeof snapshot.requestedBy === 'string' ? snapshot.requestedBy : null);
      if (requestedBy !== actorKey)
        throw new ApprovalError('Only the approval requester may execute this approval');
      if (approval.decided_by !== null && approval.decided_by === context.actorId)
        throw new ApprovalError('The approval decider may not execute this approval');
      return snapshot;
    });
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission)) throw new ApprovalError('Permission denied');
  }
}

function supportsProviderAction(
  connector: Connector,
  actionType: string,
): connector is Connector & Required<Pick<Connector, 'executeAction' | 'supportedActionTypes'>> {
  return (
    typeof connector.executeAction === 'function' &&
    Array.isArray(connector.supportedActionTypes) &&
    connector.supportedActionTypes.includes(actionType)
  );
}
