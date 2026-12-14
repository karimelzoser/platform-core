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
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { ConfigurationService } from './configuration.service.js';

@Controller('v1/configuration')
export class ConfigurationController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly configuration: ConfigurationService,
  ) {}

  @Get()
  public async list(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.read');
    return this.execute(() => this.configuration.list(context));
  }

  @Get('bundles/:bundleId')
  public async getBundle(
    @Param('bundleId') bundleId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.read');
    return this.execute(() => this.configuration.getBundle(context, bundleId));
  }

  @Post('compile')
  public async compile(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.read');
    const parsed = parseJsonObject(body, 'Configuration compile body');
    return this.configuration.compile(parsed['items']);
  }

  /**
   * Side-effect-free apply-plan preview. Read permission only, no
   * idempotency key: previewing creates nothing, so there is nothing to
   * deduplicate.
   */
  @Post('simulate')
  public async simulate(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.read');
    const parsed = parseJsonObject(body, 'Configuration simulation body');
    return this.execute(() =>
      this.configuration.simulate(context, {
        ...(parsed['items'] !== undefined ? { items: parsed['items'] } : {}),
        ...(typeof parsed['bundleId'] === 'string' ? { bundleId: parsed['bundleId'] } : {}),
        ...(typeof parsed['blueprintId'] === 'string'
          ? { blueprintId: parsed['blueprintId'] }
          : {}),
        ...(parsed['currentState'] !== undefined ? { currentState: parsed['currentState'] } : {}),
      }),
    );
  }

  @Post('blueprints')
  public async createBlueprint(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.manage');
    const parsed = parseJsonObject(body, 'Blueprint body');
    return this.execute(() =>
      this.configuration.createBlueprint(context, requireIdempotency(idempotencyKey), {
        name: parsed['name'] as string,
        ...(typeof parsed['description'] === 'string'
          ? { description: parsed['description'] }
          : {}),
        items: parsed['items'],
      }),
    );
  }

  @Post('bundles')
  public async createBundle(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.manage');
    const parsed = parseJsonObject(body, 'Setup version body');
    return this.execute(() =>
      this.configuration.createBundle(context, requireIdempotency(idempotencyKey), {
        name: parsed['name'] as string,
        ...(parsed['items'] !== undefined ? { items: parsed['items'] } : {}),
        ...(typeof parsed['blueprintId'] === 'string'
          ? { blueprintId: parsed['blueprintId'] }
          : {}),
      }),
    );
  }

  @Post('bundles/:bundleId/apply')
  public async apply(
    @Param('bundleId') bundleId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.apply');
    return this.execute(() =>
      this.configuration.apply(
        context,
        requireIdempotency(idempotencyKey),
        bundleId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('bundles/:bundleId/rollback')
  public async rollback(
    @Param('bundleId') bundleId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'configuration.apply');
    return this.execute(() =>
      this.configuration.rollback(
        context,
        requireIdempotency(idempotencyKey),
        bundleId,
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
