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
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { GovernanceError } from '@platform/governance';
import { z } from 'zod';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { GovernanceService } from './governance.service.js';

const uuidSchema = z.uuid();
const retentionSchema = z
  .object({
    dataClass: z.string().min(1).max(64),
    enabled: z.boolean(),
    retainDays: z.number().int().nullable(),
  })
  .strict();
const dryRunSchema = z
  .object({ dataClass: z.string().min(1).max(64), retainDays: z.number().int() })
  .strict();
const customerSchema = z.object({ customerId: z.uuid() }).strict();
const consentSchema = z
  .object({
    channel: z.string().min(1).max(32),
    status: z.string().min(1).max(32),
    source: z.string().min(1).max(120),
    reason: z.string().max(1000).nullable().optional(),
  })
  .strict();

/**
 * Data Governance API (workstream 17). Reads need governance.read.
 * Retention enable/shorten, customer export and customer erasure are
 * HIGH canonical commands: the first submit parks for second-person
 * approval (202 via the global filter; replay with `x-approval-id`).
 * Export download is authenticated-only and audited; no public link
 * exists. Consent update is MEDIUM and cannot create an opt-in.
 */
@Controller('v1/governance')
export class GovernanceController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly governance: GovernanceService,
  ) {}

  @Get('overview')
  public async overview(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'governance.read');
    return this.execute(() => this.governance.overview(context));
  }

  @Post('retention')
  public async setRetention(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'governance.manage');
    const parsed = parseBody(retentionSchema, body, 'Retention body');
    return this.execute(() =>
      this.governance.setRetention(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('retention/dry-run')
  public async dryRun(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'governance.read');
    const parsed = parseBody(dryRunSchema, body, 'Dry-run body');
    return this.execute(() => this.governance.dryRun(context, parsed));
  }

  @Post('exports')
  public async createExport(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'crm.customers.export');
    const parsed = parseBody(customerSchema, body, 'Export body');
    return this.execute(() =>
      this.governance.createExport(
        context,
        idempotencyKey ?? '',
        parsed.customerId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('exports/:exportId/download')
  public async downloadExport(
    @Param('exportId') exportId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'crm.customers.export');
    return this.execute(() =>
      this.governance.downloadExport(
        context,
        idempotencyKey ?? '',
        parseUuid(exportId, 'exportId'),
      ),
    );
  }

  @Post('erasures')
  public async eraseCustomer(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'crm.customers.delete');
    const parsed = parseBody(customerSchema, body, 'Erasure body');
    return this.execute(() =>
      this.governance.eraseCustomer(
        context,
        idempotencyKey ?? '',
        parsed.customerId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('customers/:customerId/consent')
  public async consent(
    @Param('customerId') customerId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    return this.execute(() =>
      this.governance.consent(context, parseUuid(customerId, 'customerId')),
    );
  }

  @Post('customers/:customerId/consent')
  public async updateConsent(
    @Param('customerId') customerId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'crm.customers.write');
    const parsed = parseBody(consentSchema, body, 'Consent body');
    return this.execute(() =>
      this.governance.updateConsent(
        context,
        idempotencyKey ?? '',
        parseUuid(customerId, 'customerId'),
        { ...parsed, reason: parsed.reason ?? null },
      ),
    );
  }

  private async context(
    authorization: string | undefined,
    tenantId: string | undefined,
    correlationId: string | undefined,
  ) {
    try {
      return await this.authentication.resolve({ authorization, tenantId, correlationId });
    } catch {
      throw new UnauthorizedException('Invalid authentication or tenant membership');
    }
  }

  private require(permissions: readonly string[], permission: string): void {
    if (!permissions.includes(permission))
      throw new ForbiddenException(`${permission} permission is required`);
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ApprovalRequiredError) throw error;
      if (error instanceof GovernanceError) {
        if (error.message.includes('permission is required'))
          throw new ForbiddenException(error.message);
        if (error.message.includes('was not found')) throw new NotFoundException(error.message);
        throw new BadRequestException(error.message);
      }
      if (error instanceof CommandExecutionError) {
        if (error.code === 'authorization_denied') throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      if (error instanceof Error) throw new BadRequestException(error.message);
      throw error;
    }
  }
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown, label: string): T {
  if (!Buffer.isBuffer(body)) throw new BadRequestException(`${label} must be JSON`);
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

function parseUuid(value: string, label: string): string {
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(`${label} must be a UUID`);
  return parsed.data;
}
