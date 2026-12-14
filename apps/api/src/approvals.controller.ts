import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApprovalRequestError, ApprovalRequiredError } from '@platform/command-execution';
import { ApprovalError, ApprovalService } from './approval.service.js';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { CustomerService } from '@platform/crm';
import { TicketsService } from './tickets.service.js';
import { IntegrationService } from './integration.service.js';

@Controller('v1/approvals')
export class ApprovalsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly approvals: ApprovalService,
    private readonly customers: CustomerService,
    private readonly tickets: TicketsService,
    private readonly integrations: IntegrationService,
  ) {}

  @Get()
  public async list(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    return this.invoke(async () =>
      this.approvals.list(await this.context(authorization, tenantId, correlationId)),
    );
  }

  @Post(':approvalId/execute')
  public async execute(
    @Param('approvalId') approvalId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.invoke(async () => {
      const context = await this.context(authorization, tenantId, correlationId);
      const merge = await this.approvals.executableMerge(context, approvalId);
      return this.customers.merge(context, idempotencyKey ?? '', merge, approvalId);
    });
  }

  @Post(':approvalId/execute-sla-policy')
  public async executeSlaPolicy(
    @Param('approvalId') approvalId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.invoke(async () => {
      const context = await this.context(authorization, tenantId, correlationId);
      const policy = await this.approvals.executableSlaPolicy(context, approvalId);
      return this.tickets.createSlaPolicy(
        context,
        idempotencyKey ?? '',
        policy.input,
        approvalId,
        policy.slaPolicyId,
      );
    });
  }

  @Post(':approvalId/execute-sla-policy-archive')
  public async executeSlaPolicyArchive(
    @Param('approvalId') approvalId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.invoke(async () => {
      const context = await this.context(authorization, tenantId, correlationId);
      const policy = await this.approvals.executableSlaPolicyArchive(context, approvalId);
      return this.tickets.archiveSlaPolicy(
        context,
        idempotencyKey ?? '',
        policy.slaPolicyId,
        approvalId,
      );
    });
  }

  @Post(':approvalId/execute-provider-action')
  public async executeProviderAction(
    @Param('approvalId') approvalId: string,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ) {
    return this.invoke(async () => {
      const context = await this.context(authorization, tenantId, correlationId);
      const providerAction = await this.approvals.executableProviderAction(context, approvalId);
      return this.integrations.requestProviderAction(
        context,
        idempotencyKey ?? '',
        providerAction.connectionId,
        { actionType: providerAction.actionType, input: providerAction.input },
        approvalId,
      );
    });
  }

  @Post(':approvalId/decision')
  public async decide(
    @Param('approvalId') approvalId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Decision body must be JSON');
    return this.invoke(async () =>
      this.approvals.decide(
        await this.context(authorization, tenantId, correlationId),
        approvalId,
        JSON.parse(body.toString('utf8')),
      ),
    );
  }

  @Post('merge-request')
  public async requestMerge(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Approval body must be JSON');
    return this.invoke(async () =>
      this.approvals.requestMerge(
        await this.context(authorization, tenantId, correlationId),
        JSON.parse(body.toString('utf8')),
      ),
    );
  }

  @Post('ticket-sla-policy-request')
  public async requestSlaPolicy(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Approval body must be JSON');
    return this.invoke(async () =>
      this.approvals.requestSlaPolicy(
        await this.context(authorization, tenantId, correlationId),
        JSON.parse(body.toString('utf8')),
      ),
    );
  }

  @Post('ticket-sla-policy-archive-request')
  public async requestSlaPolicyArchive(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Approval body must be JSON');
    return this.invoke(async () =>
      this.approvals.requestSlaPolicyArchive(
        await this.context(authorization, tenantId, correlationId),
        JSON.parse(body.toString('utf8')),
      ),
    );
  }

  @Post('provider-action-request')
  public async requestProviderAction(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Approval body must be JSON');
    return this.invoke(async () =>
      this.approvals.requestProviderAction(
        await this.context(authorization, tenantId, correlationId),
        JSON.parse(body.toString('utf8')),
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

  private async invoke<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ApprovalRequiredError) throw error;
      if (error instanceof ApprovalRequestError && error.code === 'permission_denied')
        throw new ForbiddenException(error.message);
      if (error instanceof ApprovalError || error instanceof Error)
        throw new BadRequestException(error.message);
      throw error;
    }
  }
}
