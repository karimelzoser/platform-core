import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { BillingError } from '@platform/billing';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { z } from 'zod';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { BillingService } from './billing.service.js';
import { parsePagination } from './list-query.js';

const uuidSchema = z.uuid();
const changePlanSchema = z.object({ planKey: z.string().min(1).max(64) }).strict();
const subscriptionStatusSchema = z
  .object({ status: z.enum(['active', 'past_due', 'cancelled']) })
  .strict();
const generateInvoiceSchema = z
  .object({
    periodStart: z.string().max(64).optional(),
    periodEnd: z.string().max(64).optional(),
  })
  .strict();
const markPaidSchema = z.object({ paymentReference: z.string().max(200).optional() }).strict();

/**
 * Billing API. Reads require billing.read; writes require billing.manage.
 * Plan change, subscription status and invoice issue/void/mark-paid are
 * HIGH canonical commands: the first submit parks for second-person
 * approval (202 via the global filter — replay the same call with
 * `x-approval-id` after a second person decides). Invoice generation
 * creates a draft only. No endpoint charges anyone: there is no payment
 * provider integration, and mark-paid records payment received outside
 * the platform.
 */
@Controller('v1/billing')
export class BillingController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly billing: BillingService,
  ) {}

  @Get('overview')
  public async overview(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.read');
    return this.execute(() => this.billing.overview(context));
  }

  @Get('invoices')
  public async listInvoices(
    @Query() query: Record<string, string | string[]>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.read');
    const flat: Record<string, string> = {};
    for (const [name, value] of Object.entries(query)) {
      if (name !== 'limit' && name !== 'offset')
        throw new BadRequestException(`Unknown query parameter "${name}"`);
      if (typeof value !== 'string')
        throw new BadRequestException(`Query parameter "${name}" must appear once`);
      flat[name] = value;
    }
    const pagination = parsePagination(flat.limit, flat.offset);
    return this.execute(() => this.billing.listInvoices(context, pagination));
  }

  @Get('invoices/:invoiceId')
  public async getInvoice(
    @Param('invoiceId') invoiceId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.read');
    return this.execute(() => this.billing.getInvoice(context, parseUuid(invoiceId, 'invoiceId')));
  }

  @Post('plan/change')
  public async changePlan(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    const parsed = parseBody(changePlanSchema, body, 'Plan change body');
    return this.execute(() =>
      this.billing.changePlan(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('subscription/status')
  public async setSubscriptionStatus(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    const parsed = parseBody(subscriptionStatusSchema, body, 'Subscription status body');
    return this.execute(() =>
      this.billing.setSubscriptionStatus(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('invoices')
  public async generateInvoice(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    const parsed = parseBody(generateInvoiceSchema, body ?? Buffer.from('{}'), 'Invoice body');
    return this.execute(() => this.billing.generateInvoice(context, idempotencyKey ?? '', parsed));
  }

  @Post('invoices/:invoiceId/issue')
  public async issueInvoice(
    @Param('invoiceId') invoiceId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    return this.execute(() =>
      this.billing.issueInvoice(
        context,
        idempotencyKey ?? '',
        parseUuid(invoiceId, 'invoiceId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('invoices/:invoiceId/void')
  public async voidInvoice(
    @Param('invoiceId') invoiceId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    return this.execute(() =>
      this.billing.voidInvoice(
        context,
        idempotencyKey ?? '',
        parseUuid(invoiceId, 'invoiceId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('invoices/:invoiceId/mark-paid')
  public async markInvoicePaid(
    @Param('invoiceId') invoiceId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'billing.manage');
    const parsed = parseBody(markPaidSchema, body ?? Buffer.from('{}'), 'Mark paid body');
    return this.execute(() =>
      this.billing.markInvoicePaid(
        context,
        idempotencyKey ?? '',
        parseUuid(invoiceId, 'invoiceId'),
        parsed,
        approvalId?.trim() || undefined,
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
      // The 202 approval park reaches the global filter untouched.
      if (error instanceof ApprovalRequiredError) throw error;
      if (error instanceof BillingError) {
        if (error.code === 'invoice_not_found') throw new NotFoundException(error.message);
        if (error.code === 'permission_denied') throw new ForbiddenException(error.message);
        if (error.code === 'quota_exceeded' || error.code === 'subscription_cancelled')
          throw new HttpException(error.message, 402);
        if (error.code === 'invalid_transition' || error.code === 'invoice_exists')
          throw new ConflictException(error.message);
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
