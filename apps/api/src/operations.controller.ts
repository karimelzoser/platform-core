import {
  Controller,
  ForbiddenException,
  Get,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import {
  OperationsError,
  OperationsService,
  type StuckItemsSummary,
} from './operations.service.js';

@Controller('v1/operations')
export class OperationsController {
  public constructor(
    private readonly authentication: AuthenticatedContextService,
    private readonly operations: OperationsService,
  ) {}

  /** Read-only dead-letter / stuck provider-action / failed-outbox surface. */
  @Get('stuck-items')
  public async stuckItems(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-tenant-id') tenantId: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
  ): Promise<StuckItemsSummary> {
    let context;
    try {
      context = await this.authentication.resolve({ authorization, tenantId, correlationId });
    } catch {
      throw new UnauthorizedException('Invalid authentication or tenant membership');
    }
    try {
      return await this.operations.stuckItems(context);
    } catch (error) {
      if (error instanceof OperationsError) throw new ForbiddenException(error.message);
      throw error;
    }
  }
}
