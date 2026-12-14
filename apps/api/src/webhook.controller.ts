import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers as NestHeaders,
  HttpCode,
  HttpStatus,
  Param,
  PayloadTooLargeException,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import {
  correlationId,
  parseWebhookJson,
  WebhookIngressService,
} from './webhook-ingress.service.js';

const maximumWebhookBytes = 1_048_576;

@Controller('v1/webhooks')
export class WebhookController {
  public constructor(private readonly ingress: WebhookIngressService) {}

  /**
   * Meta-style subscription handshake: echo hub.challenge only when the
   * per-connection verify token matches. All failures answer the same 401
   * so the endpoint cannot enumerate connections or connectors.
   */
  @Get(':connectorKey/:connectionId')
  public async challenge(
    @Param('connectorKey') connectorKey: string,
    @Param('connectionId') connectionId: string,
    @Query() query: Record<string, string | string[] | undefined>,
  ): Promise<string> {
    const flattened = Object.fromEntries(
      Object.entries(query).map(([name, value]) => [name, Array.isArray(value) ? value[0] : value]),
    );
    const challenge = await this.ingress.verifyChallenge({
      connectorKey,
      connectionId,
      query: flattened,
    });
    if (challenge === null) throw new UnauthorizedException('Webhook verification failed');
    return challenge;
  }

  @Post(':connectorKey/:connectionId')
  @HttpCode(HttpStatus.ACCEPTED)
  public async receive(
    @Param('connectorKey') connectorKey: string,
    @Param('connectionId') connectionId: string,
    @NestHeaders() requestHeaders: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
  ): Promise<{ deliveryId: string; duplicate: boolean }> {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Webhook body must be raw JSON');
    if (body.byteLength > maximumWebhookBytes)
      throw new PayloadTooLargeException('Webhook body too large');
    let payload: Record<string, unknown>;
    try {
      payload = parseWebhookJson(body);
    } catch {
      throw new BadRequestException('Malformed webhook JSON');
    }
    const headers = new Headers(
      Object.entries(requestHeaders)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : (value ?? '')]),
    );
    const outcome = await this.ingress.ingest({
      connectorKey,
      connectionId,
      headers,
      rawBody: body,
      payload,
      correlationId: correlationId(headers.get('x-correlation-id') ?? undefined),
    });
    // Uniform failure: unknown connector/connection, disabled connection,
    // bad signature and unparseable payload are indistinguishable to the
    // caller, so ingress cannot be used to enumerate connections (P1-5).
    if (outcome.kind !== 'accepted' && outcome.kind !== 'duplicate') {
      throw new UnauthorizedException('Webhook verification failed');
    }
    return { deliveryId: outcome.deliveryId, duplicate: outcome.kind === 'duplicate' };
  }
}
