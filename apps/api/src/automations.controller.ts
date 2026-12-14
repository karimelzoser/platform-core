import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { AutomationsService, type AutomationDraftInput } from './automations.service.js';

@Controller('v1/automations')
export class AutomationsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly automations: AutomationsService,
  ) {}

  @Get()
  public async list(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.read');
    return this.automations.list(context);
  }

  @Get('catalog')
  public async catalog(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.read');
    return this.automations.catalog();
  }

  @Get('runs')
  public async runs(
    @Query('automationId') automationId: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.runs.read');
    return this.execute(() => this.automations.listRuns(context, automationId));
  }

  @Get(':automationId')
  public async get(
    @Param('automationId') automationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.read');
    return this.execute(() => this.automations.get(context, automationId));
  }

  @Post('validate')
  public async validate(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.read');
    const parsed = parseJsonObject(body, 'Automation validation body');
    return this.automations.validate(parsed['definition']);
  }

  /**
   * Side-effect-free test-run with a synthetic trigger event. Read
   * permission only, no idempotency key: a test persists no run and
   * executes no command, so there is nothing to deduplicate.
   */
  @Post('test-run')
  public async testRun(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.read');
    const parsed = parseJsonObject(body, 'Automation test-run body');
    return this.execute(() =>
      this.automations.testRun(context, {
        ...(parsed['definition'] !== undefined ? { definition: parsed['definition'] } : {}),
        ...(typeof parsed['automationId'] === 'string'
          ? { automationId: parsed['automationId'] }
          : {}),
        ...(typeof parsed['source'] === 'string' ? { source: parsed['source'] } : {}),
        ...(typeof parsed['versionId'] === 'string' ? { versionId: parsed['versionId'] } : {}),
        ...(parsed['values'] !== undefined ? { values: parsed['values'] } : {}),
        ...(typeof parsed['now'] === 'string' ? { now: parsed['now'] } : {}),
      }),
    );
  }

  @Post()
  public async createDraft(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.create');
    return this.execute(() =>
      this.automations.createDraft(
        context,
        requireIdempotency(idempotencyKey),
        parseJsonObject(body, 'Automation body') as AutomationDraftInput,
      ),
    );
  }

  @Post(':automationId/draft')
  public async updateDraft(
    @Param('automationId') automationId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.update');
    return this.execute(() =>
      this.automations.updateDraft(
        context,
        requireIdempotency(idempotencyKey),
        automationId,
        parseJsonObject(body, 'Automation body') as AutomationDraftInput,
      ),
    );
  }

  @Post(':automationId/publish')
  public async publish(
    @Param('automationId') automationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.publish');
    return this.execute(() =>
      this.automations.publish(
        context,
        requireIdempotency(idempotencyKey),
        automationId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':automationId/enable')
  public async enable(
    @Param('automationId') automationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.update');
    return this.execute(() =>
      this.automations.setEnabled(context, requireIdempotency(idempotencyKey), automationId, true),
    );
  }

  @Post(':automationId/disable')
  public async disable(
    @Param('automationId') automationId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'automation.workflows.update');
    return this.execute(() =>
      this.automations.setEnabled(context, requireIdempotency(idempotencyKey), automationId, false),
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
      if (error instanceof CommandExecutionError) {
        if (error.code === 'authorization_denied') throw new ForbiddenException(error.message);
        throw new ConflictException(error.message);
      }
      if (error instanceof Error) throw new BadRequestException(error.message);
      throw error;
    }
  }
}

function parseJsonObject(body: unknown, label: string): Record<string, unknown> {
  if (!Buffer.isBuffer(body)) throw new BadRequestException(`${label} must be JSON`);
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object')
      throw new Error('JSON object required');
    return parsed as Record<string, unknown>;
  } catch {
    throw new BadRequestException(`${label} must be a JSON object`);
  }
}

function requireIdempotency(value: string | undefined): string {
  if (!value?.trim()) throw new BadRequestException('Idempotency-Key header is required');
  return value.trim();
}
