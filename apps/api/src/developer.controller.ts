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
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { DeveloperError } from '@platform/developer';
import { z } from 'zod';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { DeveloperService } from './developer.service.js';
import { parsePagination } from './list-query.js';

const uuidSchema = z.uuid();
const createKeySchema = z
  .object({
    name: z.string().min(1).max(120),
    scopes: z.array(z.string().min(1).max(128)).min(1).max(40),
    expiresAt: z.string().max(64).nullable().optional(),
  })
  .strict();
const createWebhookSchema = z
  .object({
    name: z.string().min(1).max(120),
    url: z.string().min(1).max(2048),
    eventTypes: z.array(z.string().min(1).max(128)).min(1).max(64),
  })
  .strict();

/**
 * Developer Platform API. Reads require developer.api_keys.read /
 * developer.webhooks.read; writes require the matching .manage
 * permission. Key create/revoke and webhook create/rotate-secret are
 * HIGH canonical commands: the first submit parks for second-person
 * approval (202 via the global filter — replay the same call with
 * `x-approval-id` after a second person decides) and the secret is
 * returned once, on the executed completion only. Disable/enable and
 * test-send are MEDIUM. API keys themselves can call this API with
 * their scopes, but can never carry the .manage permissions above.
 */
@Controller('v1/developer')
export class DeveloperController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly developer: DeveloperService,
  ) {}

  @Get('catalog')
  public async catalog(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    return this.execute(() => this.developer.catalog(context));
  }

  @Get('openapi.json')
  public async openApi(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.api_keys.read');
    return this.developer.openApi();
  }

  @Get('api-keys')
  public async listKeys(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.api_keys.read');
    return this.execute(() => this.developer.listKeys(context));
  }

  @Post('api-keys')
  public async createKey(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.api_keys.manage');
    const parsed = parseBody(createKeySchema, body, 'API key body');
    return this.execute(() =>
      this.developer.createApiKey(
        context,
        idempotencyKey ?? '',
        { name: parsed.name, scopes: parsed.scopes, expiresAt: parsed.expiresAt ?? null },
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('api-keys/:keyId/revoke')
  public async revokeKey(
    @Param('keyId') keyId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.api_keys.manage');
    return this.execute(() =>
      this.developer.revokeApiKey(
        context,
        idempotencyKey ?? '',
        parseUuid(keyId, 'keyId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('webhooks')
  public async listWebhooks(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.read');
    return this.execute(() => this.developer.listSubscriptions(context));
  }

  @Post('webhooks')
  public async createWebhook(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.manage');
    const parsed = parseBody(createWebhookSchema, body, 'Webhook body');
    return this.execute(() =>
      this.developer.createSubscription(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('webhooks/:subscriptionId/disable')
  public async disableWebhook(
    @Param('subscriptionId') subscriptionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.manage');
    return this.execute(() =>
      this.developer.setSubscriptionStatus(
        context,
        idempotencyKey ?? '',
        parseUuid(subscriptionId, 'subscriptionId'),
        'disabled',
      ),
    );
  }

  @Post('webhooks/:subscriptionId/enable')
  public async enableWebhook(
    @Param('subscriptionId') subscriptionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.manage');
    return this.execute(() =>
      this.developer.setSubscriptionStatus(
        context,
        idempotencyKey ?? '',
        parseUuid(subscriptionId, 'subscriptionId'),
        'active',
      ),
    );
  }

  @Post('webhooks/:subscriptionId/rotate-secret')
  public async rotateSecret(
    @Param('subscriptionId') subscriptionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.manage');
    return this.execute(() =>
      this.developer.rotateSubscriptionSecret(
        context,
        idempotencyKey ?? '',
        parseUuid(subscriptionId, 'subscriptionId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('webhooks/:subscriptionId/test')
  public async testWebhook(
    @Param('subscriptionId') subscriptionId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.manage');
    return this.execute(() =>
      this.developer.testSubscription(
        context,
        idempotencyKey ?? '',
        parseUuid(subscriptionId, 'subscriptionId'),
      ),
    );
  }

  @Get('webhooks/:subscriptionId/deliveries')
  public async listDeliveries(
    @Param('subscriptionId') subscriptionId: string,
    @Query() query: Record<string, string | string[]>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'developer.webhooks.read');
    const flat: Record<string, string> = {};
    for (const [name, value] of Object.entries(query)) {
      if (name !== 'limit' && name !== 'offset')
        throw new BadRequestException(`Unknown query parameter "${name}"`);
      if (typeof value !== 'string')
        throw new BadRequestException(`Query parameter "${name}" must appear once`);
      flat[name] = value;
    }
    const pagination = parsePagination(flat.limit, flat.offset);
    return this.execute(() =>
      this.developer.listDeliveries(
        context,
        parseUuid(subscriptionId, 'subscriptionId'),
        pagination,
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
      if (error instanceof DeveloperError) {
        if (error.code === 'key_not_found' || error.code === 'subscription_not_found')
          throw new NotFoundException(error.message);
        if (error.code === 'permission_denied') throw new ForbiddenException(error.message);
        if (error.code === 'invalid_state') throw new ConflictException(error.message);
        if (error.code === 'signing_not_configured') throw new HttpException(error.message, 503);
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
