import { timingSafeEqual } from 'node:crypto';
import type { MetricsRegistry } from './metrics.js';

/**
 * Queue-depth gauges fed by platform.observability_queue_snapshot()
 * (migration 0062): one SECURITY DEFINER aggregate across tenants, counts
 * and ages only — no tenant labels, no payloads. Both API and worker
 * render the same gauges at scrape time; a failed snapshot renders
 * platform_queue_snapshot_ok 0 instead of stale numbers.
 */
export interface QueueSnapshot {
  outbox_unpublished: number;
  outbox_failed: number;
  outbox_oldest_unpublished_age_seconds: number;
  automation_due: number;
  webhook_deliveries_pending: number;
  webhook_deliveries_dead: number;
  developer_webhook_deliveries_pending: number;
  developer_webhook_deliveries_dead: number;
  stuck_open_dead_letters: number;
  stuck_oldest_dead_letter_age_seconds: number;
  stuck_provider_actions: number;
  stuck_dead_letter_provider_actions: number;
}

const GAUGE_HELP: Readonly<Record<string, string>> = {
  platform_outbox_unpublished: 'Outbox events not yet published to NATS',
  platform_outbox_failed: 'Outbox events that exhausted publish attempts',
  platform_outbox_oldest_unpublished_age_seconds: 'Age of the oldest unpublished outbox event',
  platform_automation_runs_due: 'Automation runs due to advance now',
  platform_webhook_deliveries_pending: 'Inbound webhook deliveries awaiting processing',
  platform_webhook_deliveries_dead: 'Inbound webhook deliveries in dead letter',
  platform_developer_webhook_deliveries_pending: 'Developer webhook deliveries awaiting send',
  platform_developer_webhook_deliveries_dead: 'Developer webhook deliveries dead',
  platform_stuck_open_dead_letters: 'Open dead letters across sources',
  platform_stuck_oldest_dead_letter_age_seconds: 'Age of the oldest open dead letter',
  platform_stuck_provider_actions: 'Provider actions running past their lease',
  platform_stuck_dead_letter_provider_actions: 'Provider actions in dead letter',
  platform_queue_snapshot_ok: '1 when the queue snapshot query succeeded at scrape time',
  platform_db_pool_connections: 'Database pool connections by state',
  platform_backup_marker_present: '1 when the backup success marker file exists',
  platform_backup_age_seconds: 'Seconds since the backup success marker was touched',
};

export function describeQueueGauges(registry: MetricsRegistry): void {
  for (const [name, help] of Object.entries(GAUGE_HELP)) registry.describe(name, help);
}

export function renderQueueSnapshot(
  registry: MetricsRegistry,
  snapshot: QueueSnapshot | null,
): void {
  registry.setGauge('platform_queue_snapshot_ok', snapshot ? 1 : 0);
  if (!snapshot) return;
  registry.setGauge('platform_outbox_unpublished', snapshot.outbox_unpublished);
  registry.setGauge('platform_outbox_failed', snapshot.outbox_failed);
  registry.setGauge(
    'platform_outbox_oldest_unpublished_age_seconds',
    snapshot.outbox_oldest_unpublished_age_seconds,
  );
  registry.setGauge('platform_automation_runs_due', snapshot.automation_due);
  registry.setGauge('platform_webhook_deliveries_pending', snapshot.webhook_deliveries_pending);
  registry.setGauge('platform_webhook_deliveries_dead', snapshot.webhook_deliveries_dead);
  registry.setGauge(
    'platform_developer_webhook_deliveries_pending',
    snapshot.developer_webhook_deliveries_pending,
  );
  registry.setGauge(
    'platform_developer_webhook_deliveries_dead',
    snapshot.developer_webhook_deliveries_dead,
  );
  registry.setGauge('platform_stuck_open_dead_letters', snapshot.stuck_open_dead_letters);
  registry.setGauge(
    'platform_stuck_oldest_dead_letter_age_seconds',
    snapshot.stuck_oldest_dead_letter_age_seconds,
  );
  registry.setGauge('platform_stuck_provider_actions', snapshot.stuck_provider_actions);
  registry.setGauge(
    'platform_stuck_dead_letter_provider_actions',
    snapshot.stuck_dead_letter_provider_actions,
  );
}

export function renderDbPoolStats(
  registry: MetricsRegistry,
  stats: { total: number; idle: number; waiting: number } | null,
): void {
  if (!stats) return;
  registry.setGauge('platform_db_pool_connections', stats.total, { state: 'total' });
  registry.setGauge('platform_db_pool_connections', stats.idle, { state: 'idle' });
  registry.setGauge('platform_db_pool_connections', stats.waiting, { state: 'waiting' });
}

/**
 * Backup freshness hook for the DR slice: the backup job touches a
 * marker file on success; scrape renders its age. Unconfigured = no
 * series (the alert rule treats absence as "not wired yet", documented
 * in docs/OBSERVABILITY.md). Configured but missing = present 0.
 */
export function renderBackupMarker(
  registry: MetricsRegistry,
  marker: { configured: boolean; mtimeMs: number | null },
  nowMs: number = Date.now(),
): void {
  if (!marker.configured) return;
  registry.setGauge('platform_backup_marker_present', marker.mtimeMs === null ? 0 : 1);
  if (marker.mtimeMs !== null) {
    registry.setGauge('platform_backup_age_seconds', Math.max(0, (nowMs - marker.mtimeMs) / 1000));
  }
}

/**
 * /metrics access rule, shared by API and worker: a configured service
 * token (Bearer, constant-time compare) always works; without a token
 * only loopback callers may scrape. Never public unauthenticated.
 */
export function metricsAccessAllowed(input: {
  token: string | undefined;
  authorization: string | string[] | undefined;
  remoteAddress: string | undefined;
}): boolean {
  if (input.token) {
    const presented =
      typeof input.authorization === 'string' && input.authorization.startsWith('Bearer ')
        ? input.authorization.slice('Bearer '.length)
        : '';
    const expected = Buffer.from(input.token);
    const actual = Buffer.from(presented);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  const remote = (input.remoteAddress ?? '').replace(/^::ffff:/u, '');
  return remote === '127.0.0.1' || remote === '::1' || remote === 'localhost';
}
