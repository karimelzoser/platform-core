import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpException,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { BillingError } from '@platform/billing';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import {
  CampaignsService,
  type CampaignApprovalRequestInput,
  type CampaignAttributionInput,
  type CampaignAudienceInput,
  type CampaignInput,
  type CampaignScheduleInput,
  type CampaignSuppressionInput,
} from './campaigns.service.js';

@Controller('v1/campaigns')
export class CampaignsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly campaigns: CampaignsService,
  ) {}

  @Get()
  public async dashboard(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.read');
    return this.campaigns.dashboard(context);
  }

  @Post('audiences')
  public async createAudience(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.audiences.manage');
    return this.execute(() =>
      this.campaigns.createAudience(
        context,
        requireIdempotency(idempotencyKey),
        parseJsonObject(body, 'Campaign audience body') as CampaignAudienceInput,
      ),
    );
  }

  @Post()
  public async createCampaign(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.create');
    return this.execute(() =>
      this.campaigns.createCampaign(
        context,
        requireIdempotency(idempotencyKey),
        parseJsonObject(body, 'Campaign body') as CampaignInput,
      ),
    );
  }

  @Post('suppressions')
  public async addSuppression(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.update');
    return this.execute(() =>
      this.campaigns.addSuppression(
        context,
        requireIdempotency(idempotencyKey),
        parseJsonObject(body, 'Campaign suppression body') as CampaignSuppressionInput,
      ),
    );
  }

  @Post(':campaignId/schedule')
  public async scheduleCampaign(
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.update');
    this.require(context.permissions, 'campaigns.audiences.manage');
    return this.execute(() =>
      this.campaigns.scheduleCampaign(context, requireIdempotency(idempotencyKey), {
        ...(parseJsonObject(body, 'Campaign schedule body') as CampaignScheduleInput),
        campaignId,
      }),
    );
  }

  @Post(':campaignId/approval-requests')
  public async requestApproval(
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    return this.execute(() =>
      this.campaigns.requestApproval(context, {
        ...(parseJsonObject(body, 'Campaign approval body') as CampaignApprovalRequestInput),
        campaignId,
      }),
    );
  }

  @Post(':campaignId/launch')
  public async launchCampaign(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.send');
    return this.execute(() =>
      this.campaigns.launchCampaign(
        context,
        requireIdempotency(idempotencyKey),
        campaignId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':campaignId/pause')
  public async pauseCampaign(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.stop');
    return this.execute(() =>
      this.campaigns.pauseCampaign(
        context,
        requireIdempotency(idempotencyKey),
        campaignId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':campaignId/resume')
  public async resumeCampaign(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.send');
    return this.execute(() =>
      this.campaigns.resumeCampaign(
        context,
        requireIdempotency(idempotencyKey),
        campaignId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':campaignId/cancel')
  public async cancelCampaign(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.stop');
    return this.execute(() =>
      this.campaigns.cancelCampaign(
        context,
        requireIdempotency(idempotencyKey),
        campaignId,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post(':campaignId/dispatch')
  public async dispatchBatch(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.send');
    this.require(context.permissions, 'messaging.conversations.reply');
    return this.execute(() =>
      this.campaigns.dispatchBatch(context, requireIdempotency(idempotencyKey), campaignId),
    );
  }

  @Post(':campaignId/receipts/sync')
  public async syncReceipts(
    @Param('campaignId') campaignId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.update');
    return this.execute(() =>
      this.campaigns.syncReceipts(context, requireIdempotency(idempotencyKey), campaignId),
    );
  }

  @Post(':campaignId/attributions')
  public async attributeConversion(
    @Param('campaignId') campaignId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'campaigns.update');
    return this.execute(() =>
      this.campaigns.attributeConversion(context, requireIdempotency(idempotencyKey), {
        ...(parseJsonObject(body, 'Campaign attribution body') as CampaignAttributionInput),
        campaignId,
      }),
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
      if (error instanceof BillingError) throw new HttpException(error.message, 402);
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
