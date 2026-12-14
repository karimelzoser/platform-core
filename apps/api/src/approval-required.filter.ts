import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import { ApprovalRequiredError } from '@platform/command-execution';

interface HttpResponseLike {
  status(code: number): { send(body: unknown): unknown };
}

/**
 * Maps the executor's typed approval outcome to HTTP 202 for every route,
 * including controllers with no local command-error mapping (commerce,
 * shipping, tickets). The body carries the persisted approvalId so the
 * requester can replay the command with `x-approval-id` after a decision.
 * Controllers that wrap command errors locally rethrow ApprovalRequiredError
 * untouched so it reaches this filter.
 */
@Catch(ApprovalRequiredError)
export class ApprovalRequiredFilter implements ExceptionFilter {
  public catch(error: ApprovalRequiredError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<HttpResponseLike>();
    response.status(error.status).send(error.responseBody());
  }
}
