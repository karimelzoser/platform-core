import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { CustomDataError, FIELD_TYPES, RELATION_TARGETS } from '@platform/custom-data';
import { z } from 'zod';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { CustomDataService } from './custom-data.service.js';
import { parsePagination } from './list-query.js';

const uuidSchema = z.uuid();

const fieldSchema = z
  .object({
    key: z.string().min(1).max(64),
    label: z.string().min(1).max(160),
    type: z.enum(FIELD_TYPES),
    required: z.boolean().optional(),
    unique: z.boolean().optional(),
    searchable: z.boolean().optional(),
    options: z.array(z.string().max(160)).max(100).optional(),
    relationTarget: z.enum(RELATION_TARGETS).optional(),
    maxLength: z.number().int().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();

const createObjectTypeSchema = z
  .object({
    key: z.string().min(1).max(64),
    name: z.string().min(1).max(160),
    description: z.string().max(1000).optional(),
    fields: z.array(fieldSchema).min(1).max(50),
  })
  .strict();

const updateObjectTypeSchema = z
  .object({
    name: z.string().min(1).max(160).optional(),
    description: z.string().max(1000).nullable().optional(),
    status: z.enum(['active', 'archived']).optional(),
  })
  .strict();

const recordValuesSchema = z.object({ values: z.record(z.string().max(64), z.unknown()) }).strict();

/**
 * Custom Data API. Reads require custom_data.tables.read; record writes
 * require custom_data.tables.write (delete parks for approval); schema
 * changes require custom_data.schema.manage and park for second-person
 * approval (202 via the global filter — replay the same call with
 * `x-approval-id` after a second person decides).
 *
 * Record list filters are `filter.<fieldKey>=<value>` for declared
 * searchable/unique fields only, with {items,total,limit,offset} paging.
 * Unknown query parameters are a 400, never silently ignored.
 */
@Controller('v1/custom-data')
export class CustomDataController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly customData: CustomDataService,
  ) {}

  @Get('object-types')
  public async listObjectTypes(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.read');
    return this.execute(() => this.customData.listObjectTypes(context));
  }

  @Post('object-types')
  public async createObjectType(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.schema.manage');
    const parsed = parseBody(createObjectTypeSchema, body, 'Object type body');
    return this.execute(() =>
      this.customData.createObjectType(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('object-types/:objectTypeId')
  public async getSchema(
    @Param('objectTypeId') objectTypeId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.read');
    return this.execute(() =>
      this.customData.getSchema(context, parseUuid(objectTypeId, 'objectTypeId')),
    );
  }

  @Put('object-types/:objectTypeId')
  public async updateObjectType(
    @Param('objectTypeId') objectTypeId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.schema.manage');
    const parsed = parseBody(updateObjectTypeSchema, body, 'Object type body');
    return this.execute(() =>
      this.customData.updateObjectType(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('object-types/:objectTypeId/fields')
  public async addField(
    @Param('objectTypeId') objectTypeId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.schema.manage');
    const parsed = parseBody(fieldSchema, body, 'Field body');
    return this.execute(() =>
      this.customData.addField(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('object-types/:objectTypeId/fields/:fieldId/deprecate')
  public async deprecateField(
    @Param('objectTypeId') objectTypeId: string,
    @Param('fieldId') fieldId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.schema.manage');
    return this.execute(() =>
      this.customData.deprecateField(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parseUuid(fieldId, 'fieldId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('object-types/:objectTypeId/records')
  public async listRecords(
    @Param('objectTypeId') objectTypeId: string,
    @Query() query: Record<string, string | string[]>,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.read');
    const entries = new Map<string, string>();
    for (const [name, value] of Object.entries(query)) {
      if (name !== 'limit' && name !== 'offset' && !name.startsWith('filter.'))
        throw new BadRequestException(`Unknown query parameter "${name}"`);
      if (typeof value !== 'string')
        throw new BadRequestException(`Query parameter "${name}" must appear once`);
      entries.set(name, value);
    }
    const flat: Record<string, string> = Object.fromEntries(entries);
    const pagination = parsePagination(flat.limit, flat.offset);
    return this.execute(() =>
      this.customData.listRecords(
        context,
        parseUuid(objectTypeId, 'objectTypeId'),
        flat,
        pagination,
      ),
    );
  }

  @Post('object-types/:objectTypeId/records')
  public async createRecord(
    @Param('objectTypeId') objectTypeId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.write');
    const parsed = parseBody(recordValuesSchema, body, 'Record body');
    return this.execute(() =>
      this.customData.createRecord(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parsed.values,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('object-types/:objectTypeId/records/:recordId')
  public async getRecord(
    @Param('objectTypeId') objectTypeId: string,
    @Param('recordId') recordId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.read');
    return this.execute(() =>
      this.customData.getRecord(
        context,
        parseUuid(objectTypeId, 'objectTypeId'),
        parseUuid(recordId, 'recordId'),
      ),
    );
  }

  @Patch('object-types/:objectTypeId/records/:recordId')
  public async updateRecord(
    @Param('objectTypeId') objectTypeId: string,
    @Param('recordId') recordId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.write');
    const parsed = parseBody(recordValuesSchema, body, 'Record body');
    return this.execute(() =>
      this.customData.updateRecord(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parseUuid(recordId, 'recordId'),
        parsed.values,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Delete('object-types/:objectTypeId/records/:recordId')
  public async deleteRecord(
    @Param('objectTypeId') objectTypeId: string,
    @Param('recordId') recordId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'custom_data.tables.write');
    return this.execute(() =>
      this.customData.deleteRecord(
        context,
        idempotencyKey ?? '',
        parseUuid(objectTypeId, 'objectTypeId'),
        parseUuid(recordId, 'recordId'),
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
      if (error instanceof CustomDataError) {
        if (
          error.code === 'object_type_not_found' ||
          error.code === 'field_not_found' ||
          error.code === 'record_not_found'
        )
          throw new NotFoundException(error.message);
        if (error.code === 'permission_denied') throw new ForbiddenException(error.message);
        if (
          error.code === 'unique_violation' ||
          error.code === 'object_type_key_exists' ||
          error.code === 'field_key_exists'
        )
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
