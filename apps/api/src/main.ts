import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { assertRuntimeDatabaseRole } from '@platform/database';
import { ApiDatabaseService } from './api-database.service.js';
import { AppModule } from './app.module.js';
import { AiOperatorChannelProcessor } from './ai-operator-channel-processor.js';
import { ApprovalRequiredFilter } from './approval-required.filter.js';
import { loadApiConfig } from './config.js';
import { applyAbuseControls } from './http-abuse-controls.js';
import { apiLogger, applyObservability } from './observability.js';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  const adapter = new FastifyAdapter({
    // Request logging is the shared structured logger (observability.ts);
    // Fastify's default logger would log raw paths and headers.
    logger: false,
    bodyLimit: 1_048_576,
    trustProxy: config.TRUST_PROXY,
  });
  adapter.getInstance().removeContentTypeParser('application/json');
  adapter
    .getInstance()
    .addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body);
    });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
    bodyParser: false,
  });
  app.useGlobalFilters(new ApprovalRequiredFilter());
  applyObservability(app.getHttpAdapter().getInstance());
  applyAbuseControls(app.getHttpAdapter().getInstance(), config);
  // Fail closed in production if DATABASE_URL points at a role that can
  // bypass row-level security (BYPASSRLS, superuser, or table owner).
  const roleViolations = await assertRuntimeDatabaseRole(app.get(ApiDatabaseService).database, {
    enforce: config.APP_ENV === 'production',
  });
  if (roleViolations.length > 0) {
    apiLogger.warn('runtime_database_role_unsafe_outside_production', {
      violations: roleViolations,
    });
  }
  // Inbound operator channel triggers: claim/process on a short interval.
  // Failures are recorded on the trigger row (retry/dead-letter); a claim
  // error (e.g. migration 0067 not yet applied) logs and retries next tick
  // instead of taking the API down.
  const channelProcessor = app.get(AiOperatorChannelProcessor);
  let channelTickRunning = false;
  const channelTimer = setInterval(() => {
    if (channelTickRunning) return;
    channelTickRunning = true;
    void channelProcessor
      .processBatch()
      .catch((error: unknown) => {
        apiLogger.warn('operator_channel_processor_failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
      })
      .finally(() => {
        channelTickRunning = false;
      });
  }, 2_000);
  channelTimer.unref();
  await app.listen({ port: config.API_PORT, host: '0.0.0.0' });
  apiLogger.info('api_started', { port: config.API_PORT, appEnv: config.APP_ENV });
}

void bootstrap();
