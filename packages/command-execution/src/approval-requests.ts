import { randomUUID } from 'node:crypto';
import { approvalActionDigest, type ApprovalAction, type EventEnvelope } from '@platform/contracts';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import { sanitizeForAudit } from './sanitize.js';

/**
 * The one approval request/decide implementation for every domain.
 *
 * Binding rules (the two-person rule, enforced here, in CommandAuthorizer,
 * and again when the executor consumes an approval):
 * - A request is bound to its requester: the stored action digest includes
 *   the requester, so two users requesting the identical action hold
 *   distinct rows and an on-conflict reuse can only ever return the
 *   caller's own request, never a co-requester's.
 * - The requester can never decide their own request.
 * - Deciding requires BOTH `policy.approvals.decide` and the underlying
 *   action permission, for HIGH and CRITICAL alike. `policy.approvals.decide`
 *   alone is not an approver role: a manager who lacks e.g.
 *   `integrations.secrets.rotate` or `organization.roles.manage` cannot
 *   approve those actions; an owner/admin who holds the permission can.
 * - Only the requester may execute an approved request, and never the
 *   decider (enforced at authorization and consumption time).
 * - An expired REQUESTED row is expired and recreated on re-request instead
 *   of being handed back as a dead approval.
 * - Request and decision each write an audit record and a transactional
 *   outbox event in the same tenant transaction as the approval row change.
 */
export const APPROVAL_DECIDE_PERMISSION = 'policy.approvals.decide';
export const APPROVAL_REQUEST_TTL_HOURS = 24;

export interface ApprovalActorContext {
  tenantId: string;
  actorId: string | null;
  subject: string;
  requestId: string;
  correlationId: string;
  actorType: EventEnvelope['actor']['type'];
  permissions: readonly string[];
  ipAddress?: string;
  userAgent?: string;
}

export interface ApprovalRequestRecord {
  approvalId: string;
  status: string;
  expiresAt: Date;
  actionDigest: string;
  action: string;
  permission: string;
  risk: ApprovalAction['risk'];
  resourceType: string;
  resourceId: string;
  requestedBy: string;
}

export interface ApprovalDecisionRecord {
  id: string;
  status: string;
  action: string;
  risk: string;
  requestedBy: string | null;
  decidedBy: string;
}

export class ApprovalRequestError extends Error {
  public constructor(
    public readonly code:
      | 'permission_denied'
      | 'self_approval'
      | 'approval_unavailable'
      | 'approval_expired',
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalRequestError';
  }
}

/** Stable identity an approval binds to: the user id, else the subject. */
export function approvalActorKey(context: ApprovalActorContext): string {
  return context.actorId ?? context.subject;
}

export interface ApprovalDecideGuardInput {
  permissions: readonly string[];
  /** The underlying action permission stored on the approval request. */
  permission: string;
  risk: string;
  requestedBy: string | null;
  actorKey: string;
  status: string;
  expiresAt: Date;
  now: Date;
}

/**
 * Pure decide guard, separated from storage so the binding rules are unit
 * testable without a database. Throws ApprovalRequestError on any violation.
 */
export function assertApprovalDecidable(input: ApprovalDecideGuardInput): void {
  if (!input.permissions.includes(APPROVAL_DECIDE_PERMISSION)) {
    throw new ApprovalRequestError(
      'permission_denied',
      `${APPROVAL_DECIDE_PERMISSION} permission is required to decide approvals`,
    );
  }
  if (!input.permissions.includes(input.permission)) {
    throw new ApprovalRequestError(
      'permission_denied',
      `${input.permission} permission is required to decide a ${input.risk} approval for this action`,
    );
  }
  if (input.requestedBy !== null && input.requestedBy === input.actorKey) {
    throw new ApprovalRequestError(
      'self_approval',
      'An approval cannot be decided by its requester',
    );
  }
  if (input.status !== 'REQUESTED') {
    throw new ApprovalRequestError(
      'approval_unavailable',
      'Approval is no longer awaiting a decision',
    );
  }
  if (input.expiresAt <= input.now) {
    throw new ApprovalRequestError('approval_expired', 'Approval request has expired');
  }
}

type TransactionRunner = <T>(
  context: ApprovalActorContext,
  operation: (transaction: PlatformTransaction) => Promise<T>,
) => Promise<T>;

interface ApprovalRow {
  id: string;
  action: string;
  permission: string;
  risk: string;
  resource_type: string;
  resource_id: string;
  status: string;
  requested_by: string | null;
  request_snapshot: unknown;
  expires_at: Date;
}

export class ApprovalRequestService {
  private readonly runInTransaction: TransactionRunner;

  public constructor(
    private readonly database: PlatformDatabase,
    runInTransaction?: TransactionRunner,
  ) {
    this.runInTransaction =
      runInTransaction ??
      ((context, operation) => withTenantTransaction(this.database, context, operation));
  }

  /**
   * Persists (or reuses the caller's own still-valid) digest-bound approval
   * request for an action, with audit + outbox in the same transaction.
   */
  public async request(
    context: ApprovalActorContext,
    action: ApprovalAction,
    policyReason = 'approval_required',
  ): Promise<ApprovalRequestRecord> {
    return this.runInTransaction(context, (transaction) =>
      this.requestInTransaction(transaction, context, action, policyReason),
    );
  }

  /** Same as request(), inside a caller-owned tenant transaction. */
  public async requestInTransaction(
    transaction: PlatformTransaction,
    context: ApprovalActorContext,
    action: ApprovalAction,
    policyReason = 'approval_required',
  ): Promise<ApprovalRequestRecord> {
    const requestedBy = approvalActorKey(context);
    const digest = approvalActionDigest(action, requestedBy);
    // Expire-and-recreate: a stale REQUESTED row for this exact
    // requester-bound digest must not be handed back as a dead approval.
    // Because the digest binds the requester, this can only match the
    // caller's own row.
    await sql`update policy.approval_requests
      set status = 'EXPIRED', updated_at = now()
      where tenant_id = ${context.tenantId}::uuid and action_digest = ${digest}
        and status = 'REQUESTED' and expires_at <= now()`.execute(transaction);
    const result = await sql<{ id: string; status: string; expires_at: Date }>`
      insert into policy.approval_requests (
        id, tenant_id, requested_by, action, permission, risk, resource_type, resource_id,
        action_digest, request_snapshot, policy_reason, status, expires_at
      ) values (
        ${randomUUID()}::uuid, ${context.tenantId}::uuid, ${context.actorId}::uuid,
        ${action.action}, ${action.permission}, ${action.risk}, ${action.resource.type},
        ${action.resource.id}, ${digest},
        ${JSON.stringify({ ...action, requestedBy })}::jsonb,
        ${policyReason}, 'REQUESTED', now() + interval '24 hours'
      ) on conflict (tenant_id, action_digest, status) do update set updated_at = now()
      returning id, status, expires_at`.execute(transaction);
    const approval = result.rows[0];
    if (!approval) {
      throw new ApprovalRequestError(
        'approval_unavailable',
        'Approval request could not be stored',
      );
    }
    await this.writeAudit(transaction, context, 'policy.approval.request', action, {
      approvalId: approval.id,
      actionDigest: digest,
      risk: action.risk,
      requestedBy,
    });
    await this.enqueueEvent(
      transaction,
      context,
      'policy.approval.requested',
      action,
      {
        approvalId: approval.id,
        action: action.action,
        permission: action.permission,
        risk: action.risk,
        requestedBy,
        expiresAt: approval.expires_at.toISOString(),
      },
      `approval:${approval.id}:requested`,
    );
    return {
      approvalId: approval.id,
      status: approval.status,
      expiresAt: approval.expires_at,
      actionDigest: digest,
      action: action.action,
      permission: action.permission,
      risk: action.risk,
      resourceType: action.resource.type,
      resourceId: action.resource.id,
      requestedBy,
    };
  }

  /**
   * Decides a pending request. The decision, its audit record, and its
   * outbox event commit in one tenant transaction. An expired request is
   * marked EXPIRED in a committed transaction before the error is raised,
   * so the row does not linger as REQUESTED.
   */
  public async decide(
    context: ApprovalActorContext,
    approvalId: string,
    decision: 'APPROVED' | 'REJECTED',
  ): Promise<ApprovalDecisionRecord> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(approvalId)) {
      throw new ApprovalRequestError('approval_unavailable', 'Approval was not found');
    }
    const outcome = await this.runInTransaction(
      context,
      async (
        transaction,
      ): Promise<{ kind: 'decided'; record: ApprovalDecisionRecord } | { kind: 'expired' }> => {
        const selected = await sql<ApprovalRow>`
          select id, action, permission, risk, resource_type, resource_id, status,
                 requested_by, request_snapshot, expires_at
          from policy.approval_requests
          where id = ${approvalId}::uuid and tenant_id = ${context.tenantId}::uuid
          for update`.execute(transaction);
        const row = selected.rows[0];
        if (!row) {
          throw new ApprovalRequestError('approval_unavailable', 'Approval was not found');
        }
        const requestedBy = row.requested_by ?? snapshotRequestedBy(row.request_snapshot);
        const action: ApprovalAction = {
          action: row.action,
          permission: row.permission,
          risk: row.risk as ApprovalAction['risk'],
          resource: { type: row.resource_type, id: row.resource_id, tenantId: context.tenantId },
          input: {},
        };
        if (row.status === 'REQUESTED' && row.expires_at <= new Date()) {
          await sql`update policy.approval_requests
            set status = 'EXPIRED', updated_at = now()
            where id = ${approvalId}::uuid and tenant_id = ${context.tenantId}::uuid
              and status = 'REQUESTED'`.execute(transaction);
          await this.writeAudit(transaction, context, 'policy.approval.expired', action, {
            approvalId,
            requestedBy,
          });
          await this.enqueueEvent(
            transaction,
            context,
            'policy.approval.expired',
            action,
            { approvalId, action: row.action, risk: row.risk, requestedBy },
            `approval:${approvalId}:expired`,
          );
          return { kind: 'expired' };
        }
        assertApprovalDecidable({
          permissions: context.permissions,
          permission: row.permission,
          risk: row.risk,
          requestedBy,
          actorKey: approvalActorKey(context),
          status: row.status,
          expiresAt: row.expires_at,
          now: new Date(),
        });
        const updated = await sql<{ id: string; status: string }>`
          update policy.approval_requests
          set status = ${decision}, decided_by = ${context.actorId}::uuid,
              decided_at = now(), updated_at = now()
          where id = ${approvalId}::uuid and tenant_id = ${context.tenantId}::uuid
            and status = 'REQUESTED' and expires_at > now()
            and requested_by is distinct from ${context.actorId}::uuid
          returning id, status`.execute(transaction);
        const decided = updated.rows[0];
        if (!decided) {
          throw new ApprovalRequestError(
            'approval_unavailable',
            'Approval is unavailable, expired, or cannot be self-approved',
          );
        }
        await this.writeAudit(transaction, context, 'policy.approval.decision', action, {
          approvalId,
          decision,
          risk: row.risk,
          requestedBy,
          decidedBy: approvalActorKey(context),
        });
        await this.enqueueEvent(
          transaction,
          context,
          'policy.approval.decided',
          action,
          {
            approvalId,
            action: row.action,
            permission: row.permission,
            risk: row.risk,
            decision,
            requestedBy,
            decidedBy: approvalActorKey(context),
          },
          `approval:${approvalId}:decided`,
        );
        return {
          kind: 'decided',
          record: {
            id: decided.id,
            status: decided.status,
            action: row.action,
            risk: row.risk,
            requestedBy,
            decidedBy: approvalActorKey(context),
          },
        };
      },
    );
    if (outcome.kind === 'expired') {
      throw new ApprovalRequestError('approval_expired', 'Approval request has expired');
    }
    return outcome.record;
  }

  private async writeAudit(
    transaction: PlatformTransaction,
    context: ApprovalActorContext,
    auditAction: string,
    action: ApprovalAction,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await sql`insert into platform.audit_log (
      tenant_id, actor_type, actor_id, action, resource_type, resource_id,
      request_id, correlation_id, ip_address, user_agent, metadata
    ) values (
      ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
      ${auditAction}, ${action.resource.type}, ${action.resource.id},
      ${context.requestId}, ${context.correlationId},
      ${context.ipAddress ?? null}::inet, ${context.userAgent ?? null},
      ${JSON.stringify(sanitizeForAudit(metadata))}::jsonb
    )`.execute(transaction);
  }

  private async enqueueEvent(
    transaction: PlatformTransaction,
    context: ApprovalActorContext,
    eventType: string,
    action: ApprovalAction,
    data: Record<string, unknown>,
    dedupeKey: string,
  ): Promise<void> {
    await sql`insert into platform.outbox_events (
      tenant_id, event_type, source, correlation_id, causation_id, actor_type, actor_id,
      resource_type, resource_id, data, dedupe_key
    ) values (
      ${context.tenantId}::uuid, ${eventType}, 'platform',
      ${context.correlationId}, ${context.requestId}, ${context.actorType},
      ${context.actorId}::uuid, ${action.resource.type}, ${action.resource.id},
      ${JSON.stringify(sanitizeForAudit(data))}::jsonb, ${dedupeKey}
    )
    on conflict (tenant_id, dedupe_key)
    where dedupe_key is not null
    do nothing`.execute(transaction);
  }
}

function snapshotRequestedBy(snapshot: unknown): string | null {
  if (typeof snapshot === 'object' && snapshot !== null) {
    const requestedBy = (snapshot as { requestedBy?: unknown }).requestedBy;
    if (typeof requestedBy === 'string' && requestedBy.length > 0) return requestedBy;
  }
  return null;
}
