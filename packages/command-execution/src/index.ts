import { createHash, randomUUID } from 'node:crypto';
import {
  CommandAuthorizer,
  type ApprovalEvidence,
  type AuthorizationSubject,
  type CommandAuthorization,
} from '@platform/authorization';
import {
  MAX_JSON_DEPTH,
  approvalActionDigest,
  deriveTraceId,
  jsonDepthExceeds,
  type ApprovalAction,
  type EventEnvelope,
} from '@platform/contracts';
import {
  sql,
  withTenantTransaction,
  type DatabaseContext,
  type PlatformDatabase,
} from '@platform/database';
import type { Transaction } from 'kysely';
import {
  ApprovalRequestService,
  approvalActorKey,
  type ApprovalRequestRecord,
} from './approval-requests.js';
import { sanitizeForAudit } from './sanitize.js';

export {
  APPROVAL_DECIDE_PERMISSION,
  APPROVAL_REQUEST_TTL_HOURS,
  ApprovalRequestError,
  ApprovalRequestService,
  approvalActorKey,
  assertApprovalDecidable,
  type ApprovalActorContext,
  type ApprovalDecisionRecord,
  type ApprovalDecideGuardInput,
  type ApprovalRequestRecord,
} from './approval-requests.js';
export { sanitizeForAudit } from './sanitize.js';

type DatabaseTransaction = Transaction<Record<string, never>>;
type ActorType = EventEnvelope['actor']['type'];
type JsonRecord = Record<string, unknown>;

export class CommandExecutionError extends Error {
  public constructor(
    public readonly code:
      | 'approval_required'
      | 'authorization_denied'
      | 'idempotency_conflict'
      | 'idempotency_in_progress'
      | 'approval_unavailable'
      | 'invalid_input',
    message: string,
  ) {
    super(message);
    this.name = 'CommandExecutionError';
  }
}

/**
 * Typed 202-style outcome for a HIGH/CRITICAL command that needs approval:
 * the executor has persisted a digest-bound approval request for the caller
 * instead of dead-ending. The API layer maps this to HTTP 202 carrying
 * `approval`; the requester replays the same command with
 * `x-approval-id: <approvalId>` once a second person has decided it.
 * It extends CommandExecutionError so existing error handling keeps working,
 * but controllers must rethrow it untouched for the 202 mapping.
 */
export class ApprovalRequiredError extends CommandExecutionError {
  public readonly status = 202;

  public constructor(public readonly approval: ApprovalRequestRecord) {
    super(
      'approval_required',
      `Approval required for ${approval.action}; request ${approval.approvalId} is ${approval.status}`,
    );
    this.name = 'ApprovalRequiredError';
  }

  /** JSON body the API returns with HTTP 202. */
  public responseBody(): Record<string, unknown> {
    return {
      status: this.status,
      code: this.code,
      message: this.message,
      approvalId: this.approval.approvalId,
      approvalStatus: this.approval.status,
      action: this.approval.action,
      permission: this.approval.permission,
      risk: this.approval.risk,
      resourceType: this.approval.resourceType,
      resourceId: this.approval.resourceId,
      requestedBy: this.approval.requestedBy,
      expiresAt: this.approval.expiresAt.toISOString(),
    };
  }
}

export interface TenantRequestContext extends DatabaseContext {
  permissions: readonly string[];
  actorType: ActorType;
  correlationId: string;
  /** W3C trace id from the edge; derived from correlationId when absent. */
  traceId?: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface CommandDefinition<Input extends JsonRecord, Result extends JsonRecord> {
  action: string;
  permission: string;
  risk: ApprovalAction['risk'];
  resource: (input: Input) => { type: string; id: string };
  /**
   * How the resource id participates in the idempotency fingerprint.
   * 'target' (default): the id identifies an existing resource the command
   * acts on, so it is part of the fingerprint — reusing a key against a
   * different resource conflicts instead of replaying the first result.
   * 'generated': the id is minted fresh on every attempt for a resource the
   * command creates, so it cannot identify the request; the fingerprint
   * then binds action, resource type, actor, and input only, which keeps
   * legitimate create retries replaying instead of conflicting.
   */
  resourceIdentity?: 'target' | 'generated';
  event: {
    type: string;
    source?: string;
    dedupeKey?: (input: Input, result: Result) => string | undefined;
    data: (input: Input, result: Result) => JsonRecord;
  };
  audit?: {
    beforeState?: (input: Input, result: Result) => JsonRecord | undefined;
    afterState?: (input: Input, result: Result) => JsonRecord | undefined;
    metadata?: (input: Input, result: Result) => JsonRecord | undefined;
  };
  execute(transaction: DatabaseTransaction): Promise<Result>;
}

export interface CommandRequest<Input extends JsonRecord> {
  context: TenantRequestContext;
  input: Input;
  idempotencyKey: string;
  approvalId?: string | undefined;
}

export interface CommandResult<Result extends JsonRecord> {
  result: Result;
  status: number;
  replayed: boolean;
}

interface IdempotencyRow {
  request_hash: string | null;
  state: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  response_status: number | null;
  response_body: JsonRecord | null;
}

/** A stable input hash detects reuse of an idempotency key with a changed request. */
export function requestFingerprint(value: JsonRecord): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export const IDEMPOTENCY_KEY_MIN_LENGTH = 16;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

/**
 * Bounds caller-supplied idempotency keys. Short keys collide across
 * unrelated requests by accident; unbounded keys are a storage/abuse vector
 * in the idempotency ledger. Returns the trimmed key.
 */
export function assertValidIdempotencyKey(value: string): string {
  const key = value.trim();
  if (key.length < IDEMPOTENCY_KEY_MIN_LENGTH || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new CommandExecutionError(
      'idempotency_conflict',
      'Idempotency-Key must be 16-200 characters',
    );
  }
  return key;
}

/**
 * Derives a bounded internal idempotency key from a caller-supplied key.
 * Concatenating suffixes onto a caller key can exceed the maximum length;
 * hashing keeps the derivation stable for retries with the same caller key
 * while staying inside the bound. The scope must leave room for the digest.
 */
export function derivedIdempotencyKey(scope: string, callerKey: string): string {
  const digest = createHash('sha256').update(callerKey.trim()).digest('hex');
  return assertValidIdempotencyKey(`${scope}:${digest.slice(0, 48)}`);
}

export interface CommandFingerprintParts {
  action: string;
  resource: { type: string; id: string };
  resourceIdentity?: 'target' | 'generated';
  actorId: string;
  input: JsonRecord;
}

/**
 * Fingerprint of one command attempt. Binding action, resource, and actor
 * alongside the input means an idempotency key reused for a different
 * resource or by a different actor conflicts instead of silently replaying
 * the first execution's stored result — including commands whose input
 * omits the resource id (path-parameter targets). Generated resource ids
 * are excluded because they differ on every create attempt by construction;
 * see CommandDefinition.resourceIdentity.
 */
export function commandRequestFingerprint(parts: CommandFingerprintParts): string {
  return requestFingerprint({
    action: parts.action,
    actorId: parts.actorId,
    input: parts.input,
    resourceId: parts.resourceIdentity === 'generated' ? null : parts.resource.id,
    resourceType: parts.resource.type,
  });
}

/**
 * The sole write path for protected application commands. It keeps the
 * idempotency record, approved-action consumption, domain mutation, immutable
 * audit record, and outbox row in one tenant-scoped transaction.
 */
export interface CommandObservation {
  action: string;
  status: 'ok' | 'error' | 'approval_required';
  durationMs: number;
  tenantId: string;
  requestId: string;
  correlationId: string;
  traceId: string;
  replayed?: boolean;
}

/** Observability hook (queue item 20): span timing without a logger dep. */
export type CommandObserver = (observation: CommandObservation) => void;

export class CommandExecutor {
  private readonly approvals: ApprovalRequestService;
  private readonly observer: CommandObserver | undefined;

  public constructor(
    private readonly database: PlatformDatabase,
    private readonly authorizer: CommandAuthorizer,
    approvals?: ApprovalRequestService,
    options?: { observer?: CommandObserver },
  ) {
    this.approvals = approvals ?? new ApprovalRequestService(database);
    this.observer = options?.observer;
  }

  public async execute<Input extends JsonRecord, Result extends JsonRecord>(
    definition: CommandDefinition<Input, Result>,
    request: CommandRequest<Input>,
  ): Promise<CommandResult<Result>> {
    const started = performance.now();
    // Typed callers always pass a context, but the observability wrapper must
    // not mask the executor's own validation errors for malformed requests.
    const context = request.context as TenantRequestContext | undefined;
    const traceId = context?.traceId ?? deriveTraceId(context?.correlationId ?? 'unknown');
    const observe = (status: CommandObservation['status'], replayed?: boolean): void => {
      try {
        this.observer?.({
          action: definition.action,
          status,
          durationMs: Math.round((performance.now() - started) * 1000) / 1000,
          tenantId: context?.tenantId ?? 'unknown',
          requestId: context?.requestId ?? 'unknown',
          correlationId: context?.correlationId ?? 'unknown',
          traceId,
          ...(replayed !== undefined ? { replayed } : {}),
        });
      } catch {
        // Observability must never break a command.
      }
    };
    try {
      const result = await this.executeInner(definition, request);
      observe('ok', result.replayed);
      return result;
    } catch (error) {
      observe(error instanceof ApprovalRequiredError ? 'approval_required' : 'error');
      throw error;
    }
  }

  private async executeInner<Input extends JsonRecord, Result extends JsonRecord>(
    definition: CommandDefinition<Input, Result>,
    request: CommandRequest<Input>,
  ): Promise<CommandResult<Result>> {
    const idempotencyKey = assertValidIdempotencyKey(request.idempotencyKey);
    if (jsonDepthExceeds(request.input)) {
      throw new CommandExecutionError(
        'invalid_input',
        `Command input is nested deeper than ${String(MAX_JSON_DEPTH)} levels`,
      );
    }

    const resource = definition.resource(request.input);
    // A generated resource id is minted per attempt, so it cannot identify
    // the approved action: binding the approval digest to it would make
    // every replay mismatch and loop on fresh 202s (invitation/role/
    // connection/SLA creates). The approval action therefore carries a
    // stable placeholder id; the digest still binds action, permission,
    // resource type, the full input snapshot, and the requester. Audit and
    // outbox keep the real generated id.
    const approvalResource =
      definition.resourceIdentity === 'generated'
        ? { type: resource.type, id: 'generated' }
        : resource;
    const action: ApprovalAction = {
      action: definition.action,
      permission: definition.permission,
      risk: definition.risk,
      resource: { ...approvalResource, tenantId: request.context.tenantId },
      input: request.input,
    };
    const subject: AuthorizationSubject = {
      id: request.context.actorId ?? request.context.subject,
      tenantId: request.context.tenantId,
      permissions: request.context.permissions,
      authenticated: true,
    };
    const requestHash = commandRequestFingerprint({
      action: definition.action,
      resource,
      ...(definition.resourceIdentity ? { resourceIdentity: definition.resourceIdentity } : {}),
      actorId: subject.id,
      input: request.input,
    });
    const initialAuthorization = await this.authorizer.authorize(subject, action);
    if (initialAuthorization.kind === 'DENIED') {
      throw new CommandExecutionError('authorization_denied', initialAuthorization.reason);
    }
    let authorization: CommandAuthorization = initialAuthorization;
    if (initialAuthorization.kind === 'APPROVAL_REQUIRED') {
      // A consumed approval must not break a safe retry by the requester:
      // the actor-bound fingerprint means only the original executor can
      // replay the stored result.
      const replay = await this.findCompletedIdempotency(
        request.context,
        definition.action,
        idempotencyKey,
        requestHash,
      );
      if (replay) return replay as CommandResult<Result>;
      const approval = request.approvalId
        ? await this.findApproval(request.context, request.approvalId)
        : undefined;
      authorization = await this.authorizer.authorize(subject, action, approval);
      if (authorization.kind !== 'ALLOWED') {
        // No approval, or a supplied approval that is not executable by
        // this actor (pending, rejected, expired, digest/requester
        // mismatch, or the decider trying to execute): persist a
        // digest-bound request for this actor and answer 202-style with
        // its id instead of dead-ending. Every HIGH/CRITICAL command gets
        // the same request -> decide -> execute path this way.
        const record = await this.approvals.request(
          request.context,
          action,
          initialAuthorization.reason,
        );
        throw new ApprovalRequiredError(record);
      }
    }

    if (authorization.kind !== 'ALLOWED') {
      throw new CommandExecutionError('authorization_denied', authorization.reason);
    }
    const approvedAuthorization = authorization;
    return withTenantTransaction(this.database, request.context, async (transaction) => {
      const reservation = await this.reserveIdempotency(
        transaction,
        request.context.tenantId,
        definition.action,
        idempotencyKey,
        requestHash,
      );
      if (reservation.kind === 'replay') return reservation.result as CommandResult<Result>;

      if (approvedAuthorization.approvalId) {
        await this.consumeApproval(
          transaction,
          request.context,
          approvedAuthorization.approvalId,
          action,
        );
      }

      const result = await definition.execute(transaction);
      await this.writeAudit(
        transaction,
        request.context,
        definition,
        request.input,
        result,
        resource,
      );
      await this.enqueueEvent(
        transaction,
        request.context,
        definition,
        request.input,
        result,
        resource,
      );
      await this.completeIdempotency(
        transaction,
        request.context.tenantId,
        definition.action,
        idempotencyKey,
        result,
      );
      return { result, status: 200, replayed: false };
    });
  }

  private async findApproval(
    context: TenantRequestContext,
    approvalId: string,
  ): Promise<ApprovalEvidence | undefined> {
    // A malformed id is an invalid approval, not a server error.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(approvalId)) {
      return undefined;
    }
    return withTenantTransaction(this.database, context, async (transaction) => {
      const response = await sql<{
        id: string;
        action_digest: string;
        status: ApprovalEvidence['status'];
        expires_at: Date;
        requested_by: string | null;
        decided_by: string | null;
        request_snapshot: unknown;
      }>`select id, action_digest, status, expires_at, requested_by, decided_by, request_snapshot
        from policy.approval_requests where id = ${approvalId}::uuid and tenant_id = ${context.tenantId}::uuid`.execute(
        transaction,
      );
      const row = response.rows[0];
      // An unknown approval id is an invalid approval: the caller falls
      // through to creating a fresh request rather than dead-ending.
      if (!row) return undefined;
      return {
        id: row.id,
        actionDigest: row.action_digest,
        status: row.status,
        expiresAt: row.expires_at,
        requestedBy: row.requested_by ?? snapshotRequestedBy(row.request_snapshot),
        decidedBy: row.decided_by,
      };
    });
  }

  /**
   * A consumed HIGH-risk approval must not break a safe retry. Only a subject
   * that has already passed permission and current OPA evaluation reaches this
   * lookup; a changed request fingerprint still fails closed.
   */
  private async findCompletedIdempotency(
    context: TenantRequestContext,
    scope: string,
    key: string,
    requestHash: string,
  ): Promise<CommandResult<JsonRecord> | undefined> {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const response =
        await sql<IdempotencyRow>`select request_hash, state, response_status, response_body
        from platform.idempotency_keys
        where tenant_id = ${context.tenantId}::uuid and scope = ${scope} and idempotency_key = ${key}`.execute(
          transaction,
        );
      const row = response.rows[0];
      if (!row) return undefined;
      if (row.request_hash !== requestHash) {
        throw new CommandExecutionError(
          'idempotency_conflict',
          'Idempotency key was used with another request',
        );
      }
      if (row.state !== 'COMPLETED' || !row.response_body || !row.response_status) return undefined;
      return { result: row.response_body, status: row.response_status, replayed: true };
    });
  }

  private async reserveIdempotency(
    transaction: DatabaseTransaction,
    tenantId: string,
    scope: string,
    key: string,
    requestHash: string,
  ): Promise<{ kind: 'new' } | { kind: 'replay'; result: CommandResult<JsonRecord> }> {
    await sql`delete from platform.idempotency_keys
      where tenant_id = ${tenantId}::uuid and scope = ${scope} and idempotency_key = ${key}
        and expires_at is not null and expires_at <= now()`.execute(transaction);
    const inserted = await sql<{
      id: string;
    }>`insert into platform.idempotency_keys (tenant_id, scope, idempotency_key, request_hash, expires_at)
      values (${tenantId}::uuid, ${scope}, ${key}, ${requestHash}, now() + interval '24 hours')
      on conflict (tenant_id, scope, idempotency_key) do nothing
      returning id`.execute(transaction);
    const response =
      await sql<IdempotencyRow>`select request_hash, state, response_status, response_body
      from platform.idempotency_keys
      where tenant_id = ${tenantId}::uuid and scope = ${scope} and idempotency_key = ${key}
      for update`.execute(transaction);
    const row = response.rows[0];
    if (!row) throw new Error('Idempotency reservation disappeared');
    if (row.request_hash !== requestHash) {
      throw new CommandExecutionError(
        'idempotency_conflict',
        'Idempotency key was used with another request',
      );
    }
    if (row.state === 'COMPLETED' && row.response_body && row.response_status) {
      return {
        kind: 'replay',
        result: { result: row.response_body, status: row.response_status, replayed: true },
      };
    }
    if (row.state === 'IN_PROGRESS' && inserted.rows.length === 0) {
      throw new CommandExecutionError(
        'idempotency_in_progress',
        'An identical command is already executing',
      );
    }
    return { kind: 'new' };
  }

  private async consumeApproval(
    transaction: DatabaseTransaction,
    context: TenantRequestContext,
    approvalId: string,
    action: ApprovalAction,
  ): Promise<void> {
    // Final binding check inside the mutation transaction: only the
    // requester may consume the approval, never the decider, and the
    // requester-bound digest must match this exact action.
    const result = await sql<{ id: string }>`update policy.approval_requests
      set status = 'EXECUTED', execution_id = ${randomUUID()}, updated_at = now()
      where id = ${approvalId}::uuid and tenant_id = ${context.tenantId}::uuid
        and status = 'APPROVED' and expires_at > now()
        and requested_by is not distinct from ${context.actorId}::uuid
        and decided_by is distinct from ${context.actorId}::uuid
        and action_digest = ${approvalActionDigest(action, approvalActorKey(context))}
      returning id`.execute(transaction);
    if (result.rows.length !== 1) {
      throw new CommandExecutionError('approval_unavailable', 'Approval is no longer executable');
    }
  }

  private async writeAudit<Input extends JsonRecord, Result extends JsonRecord>(
    transaction: DatabaseTransaction,
    context: TenantRequestContext,
    definition: CommandDefinition<Input, Result>,
    input: Input,
    result: Result,
    resource: { type: string; id: string },
  ): Promise<void> {
    const audit = definition.audit;
    await sql`insert into platform.audit_log (
      tenant_id, actor_type, actor_id, action, resource_type, resource_id,
      request_id, correlation_id, ip_address, user_agent, before_state, after_state, metadata
    ) values (
      ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
      ${definition.action}, ${resource.type}, ${resource.id}, ${context.requestId},
      ${context.correlationId}, ${context.ipAddress ?? null}::inet, ${context.userAgent ?? null},
      ${JSON.stringify(sanitizeForAudit(audit?.beforeState?.(input, result) ?? null))}::jsonb,
      ${JSON.stringify(sanitizeForAudit(audit?.afterState?.(input, result) ?? result))}::jsonb,
      ${JSON.stringify(sanitizeForAudit(audit?.metadata?.(input, result) ?? {}))}::jsonb
    )`.execute(transaction);
  }

  private async enqueueEvent<Input extends JsonRecord, Result extends JsonRecord>(
    transaction: DatabaseTransaction,
    context: TenantRequestContext,
    definition: CommandDefinition<Input, Result>,
    input: Input,
    result: Result,
    resource: { type: string; id: string },
  ): Promise<void> {
    await sql`insert into platform.outbox_events (
      tenant_id, event_type, source, correlation_id, causation_id, actor_type, actor_id,
      resource_type, resource_id, data, dedupe_key, trace_id
    ) values (
      ${context.tenantId}::uuid, ${definition.event.type}, ${definition.event.source ?? 'platform'},
      ${context.correlationId}, ${context.requestId}, ${context.actorType}, ${context.actorId}::uuid,
      ${resource.type}, ${resource.id}, ${JSON.stringify(sanitizeForAudit(definition.event.data(input, result)))}::jsonb,
      ${definition.event.dedupeKey?.(input, result) ?? null},
      ${context.traceId ?? deriveTraceId(context.correlationId)}
    )
    on conflict (tenant_id, dedupe_key)
    where dedupe_key is not null
    do nothing`.execute(transaction);
  }

  private async completeIdempotency(
    transaction: DatabaseTransaction,
    tenantId: string,
    scope: string,
    key: string,
    result: JsonRecord,
  ): Promise<void> {
    await sql`update platform.idempotency_keys
      set state = 'COMPLETED', response_status = 200, response_body = ${JSON.stringify(result)}::jsonb
      where tenant_id = ${tenantId}::uuid and scope = ${scope} and idempotency_key = ${key}`.execute(
      transaction,
    );
  }
}

function snapshotRequestedBy(snapshot: unknown): string | null {
  if (typeof snapshot === 'object' && snapshot !== null) {
    const requestedBy = (snapshot as { requestedBy?: unknown }).requestedBy;
    if (typeof requestedBy === 'string' && requestedBy.length > 0) return requestedBy;
  }
  return null;
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new Error('Value is nested too deeply');
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalJson(entry, depth + 1)).join(',')}]`;
  const record = value as JsonRecord;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], depth + 1)}`)
    .join(',')}}`;
}
