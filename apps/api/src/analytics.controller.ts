import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { AnalyticsError, type AnalyticsQueryInput } from '@platform/analytics';
import { AnalyticsService } from './analytics.service.js';
import { AuthenticatedContextService } from './authenticated-context.service.js';

/**
 * Analytics / ROI API (read-only). Every route requires analytics.read.
 * Query parameters are exactly `from`, `to`, `granularity`; unknown
 * parameters, malformed ranges and bad granularities are 400, an unknown
 * metric key is 404. Nothing is silently corrected or defaulted beyond the
 * documented last-30-days default when from/to are both omitted.
 */
@Controller('v1/analytics')
export class AnalyticsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly analytics: AnalyticsService,
  ) {}

  @Get('definitions')
  public async definitions(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'analytics.read');
    return this.analytics.definitions();
  }

  @Get('overview')
  public async overview(
    @Query() query: Record<string, unknown>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'analytics.read');
    return this.execute(() => this.analytics.overview(context, parseQuery(query)));
  }

  @Get('roi')
  public async roi(
    @Query() query: Record<string, unknown>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'analytics.read');
    return this.execute(() => this.analytics.roi(context, parseQuery(query)));
  }

  @Get('metrics/:key')
  public async metric(
    @Param('key') key: string,
    @Query() query: Record<string, unknown>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'analytics.read');
    return this.execute(() => this.analytics.metric(context, key, parseQuery(query)));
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
      if (error instanceof AnalyticsError) {
        if (error.code === 'unknown_metric') throw new NotFoundException(error.message);
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}

const ALLOWED_PARAMETERS = new Set(['from', 'to', 'granularity']);

function parseQuery(query: Record<string, unknown>): AnalyticsQueryInput {
  const input: AnalyticsQueryInput = {};
  for (const [name, value] of Object.entries(query)) {
    if (!ALLOWED_PARAMETERS.has(name))
      throw new BadRequestException(`Unknown query parameter "${name}"`);
    if (typeof value !== 'string' || value.trim() === '')
      throw new BadRequestException(`Query parameter "${name}" must be a single non-empty value`);
    if (name === 'from') input.from = value;
    else if (name === 'to') input.to = value;
    else input.granularity = value;
  }
  return input;
}
