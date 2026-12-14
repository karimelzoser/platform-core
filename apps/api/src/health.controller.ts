import { Controller, Get, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from '@platform/database';
import {
  evaluateReadiness,
  httpProbe,
  metricsAccessAllowed,
  tcpProbe,
  tcpTarget,
  type HealthProbe,
} from '@platform/observability';
import { ApiDatabaseService } from './api-database.service.js';
import { loadApiConfig } from './config.js';
import { apiLogger, renderApiMetrics } from './observability.js';

/**
 * Health and metrics surface (queue item 20).
 * - GET /health        legacy shape, process-up only (existing probes).
 * - GET /health/live   liveness: process answers, no dependency checks.
 * - GET /health/ready  readiness: DB + OPA critical; NATS/Temporal TCP
 *                      reachability and the AI gateway non-critical when
 *                      configured. Down critical = 503, degraded = 200.
 * - GET /metrics       Prometheus text; service token when METRICS_TOKEN
 *                      is set, loopback-only otherwise. Never public.
 * Readiness/metrics bodies carry component names and counts only — no
 * tenant data, no dependency URLs or credentials.
 */
@Controller()
export class HealthController {
  public constructor(private readonly database: ApiDatabaseService) {}

  @Get('health')
  public health(): { status: 'ok'; service: 'api' } {
    return { status: 'ok', service: 'api' };
  }

  @Get('health/live')
  public live(): { status: 'ok'; service: 'api'; uptimeSeconds: number } {
    return { status: 'ok', service: 'api', uptimeSeconds: Math.round(process.uptime()) };
  }

  @Get('health/ready')
  public async ready(@Res() reply: FastifyReply): Promise<void> {
    const config = loadApiConfig();
    const nats = tcpTarget(config.NATS_URL);
    const temporal = tcpTarget(config.TEMPORAL_ADDRESS);
    const probes: HealthProbe[] = [
      {
        name: 'database',
        critical: true,
        check: async () => {
          await sql`select 1`.execute(this.database.database);
          return true;
        },
      },
      {
        name: 'opa',
        critical: true,
        check: httpProbe(new URL('/health', config.OPA_URL).toString()),
      },
      {
        name: 'nats',
        critical: false,
        ...(nats ? { check: tcpProbe(nats.host, nats.port) } : {}),
      },
      {
        name: 'temporal',
        critical: false,
        ...(temporal ? { check: tcpProbe(temporal.host, temporal.port) } : {}),
      },
      {
        name: 'aiGateway',
        critical: false,
        ...(config.AI_GATEWAY_URL && !config.ENABLE_FAKE_OPERATOR_PROVIDER
          ? { check: httpProbe(new URL('/health', config.AI_GATEWAY_URL).toString()) }
          : {}),
      },
    ];
    const report = await evaluateReadiness(probes);
    if (!report.ready) {
      apiLogger.warn('readiness_down', {
        components: report.components
          .filter((component) => component.status === 'down')
          .map((component) => component.name),
      });
    }
    await reply
      .code(report.ready ? 200 : 503)
      .header('content-type', 'application/json; charset=utf-8')
      .send({ service: 'api', ...report });
  }

  @Get('metrics')
  public async metrics(@Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const config = loadApiConfig();
    const allowed = metricsAccessAllowed({
      token: config.METRICS_TOKEN,
      authorization: request.headers.authorization,
      // Raw socket address, not request.ip: a forwarded header must
      // never turn a public caller into a "loopback" scraper.
      remoteAddress: request.raw.socket.remoteAddress,
    });
    if (!allowed) {
      await reply.code(401).header('www-authenticate', 'Bearer').send({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Metrics require the service token or a loopback caller',
      });
      return;
    }
    const body = await renderApiMetrics(this.database.database, config.BACKUP_MARKER_FILE);
    await reply
      .code(200)
      .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(body);
  }
}
