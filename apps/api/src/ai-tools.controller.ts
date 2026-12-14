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
import { AiToolError } from '@platform/ai-tools';
import { BillingError } from '@platform/billing';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { z } from 'zod';
import { AiToolsService } from './ai-tools.service.js';
import { AuthenticatedContextService } from './authenticated-context.service.js';

const executeBodySchema = z
  .object({
    version: z.number().int().min(1).optional(),
    input: z.unknown(),
    dryRun: z.boolean().optional(),
  })
  .strict();

const grantBodySchema = z
  .object({
    version: z.number().int().min(1).optional(),
    enabled: z.boolean(),
  })
  .strict();

/**
 * AI typed-tool API. Catalog/describe are permission- and grant-filtered;
 * execute proposes one allowlisted tool and runs it as the per-tenant AI
 * service identity through the canonical command path. HIGH/CRITICAL tools
 * answer 202 with the persisted approval id (global ApprovalRequiredFilter);
 * replay the same call with `x-approval-id` after a second person decides.
 */
@Controller('v1/ai/tools')
export class AiToolsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly aiTools: AiToolsService,
  ) {}

  @Get()
  public async catalog(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.tools.read');
    return this.execute(() => this.aiTools.catalog(context));
  }

  @Get('grants')
  public async grants(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.tools.read');
    return this.execute(() => this.aiTools.listGrants(context));
  }

  @Get(':toolId')
  public async describe(
    @Param('toolId') toolId: string,
    @Query('version') version: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.tools.read');
    return this.execute(() => this.aiTools.describe(context, toolId, parseVersion(version)));
  }

  @Put(':toolId/grant')
  public async setGrant(
    @Param('toolId') toolId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.tools.manage');
    const parsed = grantBodySchema.safeParse(parseJsonBody(body, 'Grant body'));
    if (!parsed.success) throw new BadRequestException('Grant body is invalid');
    return this.execute(() =>
      this.aiTools.setGrant(
        context,
        idempotencyKey ?? '',
        { toolId, version: parsed.data.version, enabled: parsed.data.enabled },
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':toolId/execute')
  @HttpCode(HttpStatus.OK)
  public async executeTool(
    @Param('toolId') toolId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'ai.operators.run');
    const parsed = executeBodySchema.safeParse(parseJsonBody(body, 'Tool call body'));
    if (!parsed.success) throw new BadRequestException('Tool call body is invalid');
    return this.execute(() =>
      this.aiTools.execute(
        context,
        {
          toolId,
          version: parsed.data.version,
          input: parsed.data.input,
          dryRun: parsed.data.dryRun,
        },
        idempotencyKey,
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
      if (error instanceof BillingError) throw new HttpException(error.message, 402);
      if (error instanceof AiToolError) {
        if (error.code === 'unknown_tool' || error.code === 'unknown_tool_version')
          throw new NotFoundException(error.message);
        if (error.code === 'permission_denied' || error.code === 'tool_not_granted')
          throw new ForbiddenException(error.message);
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

function parseVersion(version: string | undefined): number | undefined {
  if (version === undefined) return undefined;
  const parsed = Number(version);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new BadRequestException('version must be a positive integer');
  return parsed;
}

function parseJsonBody(body: unknown, label: string): unknown {
  if (!Buffer.isBuffer(body)) throw new BadRequestException(`${label} must be JSON`);
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new BadRequestException(`${label} must be valid JSON`);
  }
}
