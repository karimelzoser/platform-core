import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequiredError, CommandExecutionError } from '@platform/command-execution';
import { KnowledgeError } from '@platform/knowledge';
import { z } from 'zod';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { KnowledgeService } from './knowledge.service.js';

const scopeSchema = z.enum(['members', 'managers', 'admins']);
const uuidSchema = z.uuid();

const createCollectionSchema = z
  .object({
    name: z.string().min(1).max(160),
    description: z.string().max(1000).optional(),
    accessScope: scopeSchema.optional(),
  })
  .strict();

const setScopeSchema = z.object({ accessScope: scopeSchema }).strict();

const ingestDocumentSchema = z
  .object({
    collectionId: uuidSchema,
    title: z.string().min(1).max(300),
    content: z.string().min(1).max(200_000),
    accessScope: scopeSchema.optional(),
    language: z.enum(['en', 'ar', 'mixed', 'unknown']).optional(),
    sourceType: z.enum(['text', 'markdown']).optional(),
  })
  .strict();

const reingestDocumentSchema = z
  .object({
    title: z.string().min(1).max(300).optional(),
    content: z.string().min(1).max(200_000),
    accessScope: scopeSchema.optional(),
  })
  .strict();

const searchSchema = z
  .object({
    query: z.string().min(1).max(1000),
    collectionIds: z.array(uuidSchema).max(50).optional(),
    limit: z.number().int().min(1).max(25).optional(),
    minScore: z.number().min(0).max(1).optional(),
  })
  .strict();

/**
 * Knowledge API. Reads and search require knowledge.read and are scoped in
 * SQL by the caller's permission rank; ingest requires knowledge.write;
 * collection/scope/delete configuration requires knowledge.manage and parks
 * for second-person approval (202 via the global filter — replay the same
 * call with `x-approval-id` after a second person decides).
 */
@Controller('v1/knowledge')
export class KnowledgeController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly knowledge: KnowledgeService,
  ) {}

  @Get('collections')
  public async listCollections(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.read');
    return this.execute(() => this.knowledge.listCollections(context));
  }

  @Post('collections')
  public async createCollection(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.manage');
    const parsed = parseBody(createCollectionSchema, body, 'Collection body');
    return this.execute(() =>
      this.knowledge.createCollection(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Put('collections/:collectionId/scope')
  public async setCollectionScope(
    @Param('collectionId') collectionId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.manage');
    const parsed = parseBody(setScopeSchema, body, 'Scope body');
    return this.execute(() =>
      this.knowledge.setCollectionScope(
        context,
        idempotencyKey ?? '',
        parseUuid(collectionId, 'collectionId'),
        parsed.accessScope,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Get('documents')
  public async listDocuments(
    @Query('collectionId') collectionId: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.read');
    return this.execute(() =>
      this.knowledge.listDocuments(
        context,
        collectionId ? parseUuid(collectionId, 'collectionId') : undefined,
      ),
    );
  }

  @Get('documents/:documentId')
  public async getDocument(
    @Param('documentId') documentId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.read');
    return this.execute(() =>
      this.knowledge.getDocument(context, parseUuid(documentId, 'documentId')),
    );
  }

  @Post('documents')
  public async ingestDocument(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.write');
    const parsed = parseBody(ingestDocumentSchema, body, 'Document body');
    return this.execute(() =>
      this.knowledge.ingestDocument(
        context,
        idempotencyKey ?? '',
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Put('documents/:documentId')
  public async reingestDocument(
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.write');
    const parsed = parseBody(reingestDocumentSchema, body, 'Document body');
    return this.execute(() =>
      this.knowledge.reingestDocument(
        context,
        idempotencyKey ?? '',
        parseUuid(documentId, 'documentId'),
        parsed,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Put('documents/:documentId/scope')
  public async setDocumentScope(
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.manage');
    const parsed = parseBody(setScopeSchema, body, 'Scope body');
    return this.execute(() =>
      this.knowledge.setDocumentScope(
        context,
        idempotencyKey ?? '',
        parseUuid(documentId, 'documentId'),
        parsed.accessScope,
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Delete('documents/:documentId')
  public async deleteDocument(
    @Param('documentId') documentId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-approval-id') approvalId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.manage');
    return this.execute(() =>
      this.knowledge.deleteDocument(
        context,
        idempotencyKey ?? '',
        parseUuid(documentId, 'documentId'),
        approvalId?.trim() || undefined,
      ),
    );
  }

  @Post('search')
  @HttpCode(HttpStatus.OK)
  public async search(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    const context = await this.context(authorization, tenantId, correlationId);
    this.require(context.permissions, 'knowledge.read');
    const parsed = parseBody(searchSchema, body, 'Search body');
    return this.execute(() => this.knowledge.search(context, parsed));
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
      if (error instanceof KnowledgeError) {
        if (error.code === 'collection_not_found' || error.code === 'document_not_found')
          throw new NotFoundException(error.message);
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
