import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { AiOperatorError, operatorModeSchema } from '@platform/ai-tools/operators';
import { BillingError } from '@platform/billing';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { z } from 'zod';
import { AiOperatorsService } from './ai-operators.service.js';
import { AuthenticatedContextService } from './authenticated-context.service.js';

const configureBodySchema = z
  .object({
    mode: operatorModeSchema,
    killSwitch: z.boolean().optional(),
    channelTriggerEnabled: z.boolean().optional(),
    minConfidence: z.number().min(0).max(1).optional(),
    toolGrants: z
      .array(
        z
          .object({
            toolId: z.string().min(1).max(160),
            toolVersion: z.number().int().min(1),
          })
          .strict(),
      )
      .max(32)
      .nullable()
      .optional(),
    knowledgeCollectionIds: z.array(z.guid()).max(64).optional(),
    caps: z
      .object({
        dailyRunCap: z.number().int().min(1).optional(),
        hourlyRunCap: z.number().int().min(1).optional(),
        dailyCostCapMinor: z.number().int().min(0).optional(),
        maxProposalsPerRun: z.number().int().min(1).max(10).optional(),
        maxOutputTokens: z.number().int().min(1).max(8192).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const killSwitchBodySchema = z.object({ on: z.boolean() }).strict();

const runBodySchema = z
  .object({
    text: z.string().min(1).max(8000),
    language: z.enum(['en', 'ar']).optional(),
  })
  .strict();

const resumeBodySchema = z.object({ approvalId: z.guid().optional() }).strict();

/**
 * AI operator API (workstream 11). Listing/run history need
 * ai.operators.read; running needs ai.operators.run; mode/config changes and
 * kill-switch-off are HIGH canonical commands that answer 202 with the
 * persisted approval id (global ApprovalRequiredFilter) and apply only when
 * replayed with `x-approval-id` after a second person decides. Kill-switch-on
 * is MEDIUM and immediate. A run outcome (suggested / awaiting approval /
 * executed / handed over / blocked) is a recorded result, not an error.
 */
@Controller('v1/ai/operators')
export class AiOperatorsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly operators: AiOperatorsService,
  ) {}

  @Get()
  public async list(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.read');
    return this.execute(() => this.operators.listOperators(context));
  }

  @Get('runs')
  public async runs(
    @Query('operatorId') operatorId: string | undefined,
    @Query('limit') limit: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.read');
    const parsedLimit = limit === undefined ? 50 : Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100)
      throw new BadRequestException('limit must be an integer between 1 and 100');
    return this.execute(() =>
      this.operators.listRuns(context, operatorId?.trim() || undefined, parsedLimit),
    );
  }

  @Put(':operatorId/config')
  public async configure(
    @Param('operatorId') operatorId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.manage');
    const parsed = configureBodySchema.safeParse(parseJsonBody(body, 'Operator config body'));
    if (!parsed.success) throw new BadRequestException('Operator config body is invalid');
    return this.execute(() =>
      this.operators.configure(
        context,
        idempotencyKey ?? '',
        operatorId,
        parsed.data,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':operatorId/evals/run')
  @HttpCode(HttpStatus.OK)
  public async runEvals(
    @Param('operatorId') operatorId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.manage');
    return this.execute(() => this.operators.runEvals(context, operatorId));
  }

  @Post('kill-switch')
  @HttpCode(HttpStatus.OK)
  public async tenantKillSwitch(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.manage');
    const parsed = killSwitchBodySchema.safeParse(parseJsonBody(body, 'Kill switch body'));
    if (!parsed.success) throw new BadRequestException('Kill switch body is invalid');
    return this.execute(() =>
      this.operators.setKillSwitch(
        context,
        idempotencyKey ?? '',
        null,
        parsed.data.on,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':operatorId/kill-switch')
  @HttpCode(HttpStatus.OK)
  public async operatorKillSwitch(
    @Param('operatorId') operatorId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.manage');
    const parsed = killSwitchBodySchema.safeParse(parseJsonBody(body, 'Kill switch body'));
    if (!parsed.success) throw new BadRequestException('Kill switch body is invalid');
    return this.execute(() =>
      this.operators.setKillSwitch(
        context,
        idempotencyKey ?? '',
        operatorId,
        parsed.data.on,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':operatorId/run')
  @HttpCode(HttpStatus.OK)
  public async run(
    @Param('operatorId') operatorId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.run');
    const parsed = runBodySchema.safeParse(parseJsonBody(body, 'Operator run body'));
    if (!parsed.success) throw new BadRequestException('Operator run body is invalid');
    return this.execute(() => this.operators.run(context, operatorId, parsed.data));
  }

  @Post('runs/:runId/resume')
  @HttpCode(HttpStatus.OK)
  public async resume(
    @Param('runId') runId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.manage');
    const parsed = resumeBodySchema.safeParse(
      body === undefined || (Buffer.isBuffer(body) && body.length === 0)
        ? {}
        : parseJsonBody(body, 'Resume body'),
    );
    if (!parsed.success) throw new BadRequestException('Resume body is invalid');
    return this.execute(() => this.operators.resumeRun(context, runId, parsed.data.approvalId));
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
      if (error instanceof BillingError) throw new HttpException(error.message, 402);
      if (error instanceof AiOperatorError) {
        if (error.code === 'unknown_operator') throw new NotFoundException(error.message);
        if (error.code === 'permission_denied') throw new ForbiddenException(error.message);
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

function parseJsonBody(body: unknown, label: string): unknown {
  if (!Buffer.isBuffer(body)) throw new BadRequestException(`${label} must be JSON`);
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new BadRequestException(`${label} must be valid JSON`);
  }
}
