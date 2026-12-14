import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { z, ZodError } from 'zod';
import {
  ADMIN_MANAGE_PERMISSION,
  AdminError,
  AdminService,
  parseAuditFilter,
} from './admin.service.js';
import { AiOperatorsService } from './ai-operators.service.js';
import {
  AuthenticatedContextService,
  type AuthenticatedTenantContext,
} from './authenticated-context.service.js';
import { AutomationsInvariantError, AutomationsService } from './automations.service.js';
import { IdentityInvariantError, IdentityService } from './identity.service.js';
import { IntegrationService } from './integration.service.js';
import { parsePagination } from './list-query.js';

const uuidSchema = z.uuid();
const memberRolesSchema = z.object({ roleIds: z.array(uuidSchema).min(1).max(20) }).strict();
const memberRemoveSchema = z
  .object({ reason: z.string().trim().min(1).max(500).optional() })
  .strict();
const invitationResendSchema = z
  .object({
    expiresInHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 30)
      .optional(),
  })
  .strict();
const killSwitchSchema = z.object({ on: z.boolean() }).strict();

/**
 * Admin Control Center API (workstream 16). Reads are tenant-scoped and
 * require admin.settings.read (audit viewer also audit.read). Controls
 * require admin.settings.manage plus the canonical command's own
 * permission, and delegate to the owning service — this controller
 * writes nothing itself. HIGH controls park for second-person approval
 * (202 via the global filter; replay with x-approval-id after a second
 * person decides): member role change/remove, invitation resend,
 * connector disconnect, automation pause-all, and turning the AI kill
 * switch OFF. Turning the kill switch ON and invitation revoke are
 * MEDIUM and immediate.
 */
@Controller('v1/admin')
export class AdminController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly admin: AdminService,
    private readonly identity: IdentityService,
    private readonly operators: AiOperatorsService,
    private readonly integrations: IntegrationService,
    private readonly automations: AutomationsService,
  ) {}

  @Get('overview')
  public async overview(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    return this.execute(() => this.admin.overview(context));
  }

  @Get('health')
  public async health(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    return this.execute(() => this.admin.health(context));
  }

  @Get('audit')
  public async audit(
    @Query() query: Record<string, string | string[]>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    const allowed = ['actorId', 'actorType', 'action', 'from', 'to', 'limit', 'offset'];
    const flat: Record<string, string> = {};
    for (const [name, value] of Object.entries(query)) {
      if (!allowed.includes(name))
        throw new BadRequestException(`Unknown query parameter "${name}"`);
      if (typeof value !== 'string')
        throw new BadRequestException(`Query parameter "${name}" must appear once`);
      flat[name] = value;
    }
    const pagination = parsePagination(flat.limit, flat.offset, 25);
    return this.execute(() =>
      this.admin.auditLog(
        context,
        parseAuditFilter({
          actorId: flat.actorId,
          actorType: flat.actorType,
          action: flat.action,
          from: flat.from,
          to: flat.to,
          limit: pagination.limit,
          offset: pagination.offset,
        }),
      ),
    );
  }

  @Post('members/:membershipId/roles')
  public async setMemberRoles(
    @Param('membershipId') membershipId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'organization.members.manage',
    );
    const parsed = parseBody(memberRolesSchema, body, 'Member roles body');
    return this.execute(() =>
      this.identity.setMemberRoles(
        context,
        requireIdempotency(idempotencyKey),
        { membershipId: parseUuid(membershipId, 'membershipId'), roleIds: parsed.roleIds },
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('members/:membershipId/remove')
  public async removeMember(
    @Param('membershipId') membershipId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'organization.members.manage',
    );
    const parsed = parseOptionalBody(memberRemoveSchema, body, 'Member remove body');
    return this.execute(() =>
      this.identity.setMemberStatus(
        context,
        requireIdempotency(idempotencyKey),
        {
          membershipId: parseUuid(membershipId, 'membershipId'),
          status: 'REMOVED',
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        },
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('invitations/:invitationId/resend')
  public async resendInvitation(
    @Param('invitationId') invitationId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'organization.members.invite',
    );
    const parsed = parseOptionalBody(invitationResendSchema, body, 'Invitation resend body');
    return this.execute(() =>
      this.identity.resendInvitation(
        context,
        requireIdempotency(idempotencyKey),
        parseUuid(invitationId, 'invitationId'),
        parsed.expiresInHours ?? 168,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('invitations/:invitationId/revoke')
  public async revokeInvitation(
    @Param('invitationId') invitationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'organization.members.invite',
    );
    return this.execute(() =>
      this.identity.revokeInvitation(
        context,
        requireIdempotency(idempotencyKey),
        parseUuid(invitationId, 'invitationId'),
      ),
    );
  }

  @Post('ai/kill-switch')
  public async setKillSwitch(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'ai.operators.manage',
    );
    const parsed = parseBody(killSwitchSchema, body, 'Kill switch body');
    return this.execute(() =>
      this.operators.setKillSwitch(
        context,
        requireIdempotency(idempotencyKey),
        null,
        parsed.on,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('connections/:connectionId/disable')
  public async disableConnection(
    @Param('connectionId') connectionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'integrations.manage',
    );
    return this.execute(() =>
      this.integrations.disconnect(
        context,
        requireIdempotency(idempotencyKey),
        parseUuid(connectionId, 'connectionId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('automations/pause-all')
  public async pauseAllAutomations(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.controlContext(
      authorization,
      tenantId,
      correlationId,
      'automation.workflows.publish',
    );
    return this.execute(() =>
      this.automations.pauseAll(
        context,
        requireIdempotency(idempotencyKey),
        approvalId?.trim() || undefined,
      ),
    );
  }

  private async context(
    authorization: string | undefined,
    tenantId: string | undefined,
    correlationId: string | undefined,
  ): Promise<AuthenticatedTenantContext> {
    try {
      return await this.authentication.resolve({ authorization, tenantId, correlationId });
    } catch {
      throw new UnauthorizedException('Invalid authentication or tenant membership');
    }
  }

  /** Controls need admin.settings.manage AND the canonical command permission. */
  private async controlContext(
    authorization: string | undefined,
    tenantId: string | undefined,
    correlationId: string | undefined,
    canonicalPermission: string,
  ): Promise<AuthenticatedTenantContext> {
    const context = await this.context(authorization, tenantId, correlationId);
    for (const permission of [ADMIN_MANAGE_PERMISSION, canonicalPermission]) {
      if (!context.permissions.includes(permission))
        throw new ForbiddenException(`${permission} permission is required`);
    }
    return context;
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      // The 202 approval park reaches the global filter untouched.
      if (error instanceof ApprovalRequiredError) throw error;
      if (error instanceof AdminError) {
        if (error.code === 'permission_denied') throw new ForbiddenException(error.message);
        if (error.code === 'organization_not_found') throw new NotFoundException(error.message);
        throw new BadRequestException(error.message);
      }
      if (error instanceof IdentityInvariantError || error instanceof AutomationsInvariantError)
        throw new ConflictException(error.message);
      if (error instanceof ZodError)
        throw new BadRequestException(error.issues[0]?.message ?? 'Invalid input');
      if (error instanceof CommandExecutionError) {
        if (error.code === 'authorization_denied') throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown, label: string): T {
  if (!Buffer.isBuffer(body) || body.length === 0)
    throw new BadRequestException(`${label} must be JSON`);
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new BadRequestException(`${label} must be valid JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new BadRequestException(`${label} is invalid`);
  return parsed.data;
}

function parseOptionalBody<T extends object>(
  schema: z.ZodType<T>,
  body: unknown,
  label: string,
): T {
  if (body === undefined || (Buffer.isBuffer(body) && body.length === 0)) return {} as T;
  return parseBody(schema, body, label);
}

function parseUuid(value: string, label: string): string {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(`${label} must be a UUID`);
  return parsed.data;
}

function requireIdempotency(value: string | undefined): string {
  if (!value?.trim()) throw new BadRequestException('Idempotency-Key is required');
  return value.trim();
}
