/**
 * Service-level objectives (queue item 21): the single typed source for
 * availability / latency / lag targets per surface. docs/SLO.md explains
 * them in plain words; ops/prometheus/alerts.yml carries the burn-rate
 * rules whose thresholds are derived from these numbers (a unit test in
 * this package reads alerts.yml and fails if the two drift apart).
 *
 * Targets are starting points for a platform without production traffic
 * history yet. They are deliberately attainable (99.9% monthly, not
 * 99.99%) so the error budget is a real management tool instead of a
 * permanently-red dashboard. Tighten them only with measured evidence.
 */

export type SloSurface =
  | 'api-reads'
  | 'command-execution'
  | 'webhook-ingress'
  | 'campaign-dispatch'
  | 'automation-runs';

export interface SloDefinition {
  readonly surface: SloSurface;
  /** Plain-words statement of what "good" means for this surface. */
  readonly statement: string;
  /** Fraction of good events over the window, e.g. 0.999 = 99.9%. */
  readonly availabilityTarget: number;
  /** Rolling measurement window in days. */
  readonly windowDays: number;
  /**
   * Latency/lag objective: this percentile of events must complete (or
   * start, for lag surfaces) within `latencyBudgetSeconds`. Null when the
   * surface has no meaningful per-event latency (none currently).
   */
  readonly latencyPercentile: number;
  readonly latencyBudgetSeconds: number;
  /** Prometheus series the objective is measured from (item 20 metrics). */
  readonly measuredBy: string;
}

export const SLO_DEFINITIONS: readonly SloDefinition[] = [
  {
    surface: 'api-reads',
    statement:
      'Operator read requests (inbox, customers, tickets, analytics) succeed without a server error and feel instant.',
    availabilityTarget: 0.999,
    windowDays: 30,
    latencyPercentile: 0.95,
    latencyBudgetSeconds: 0.5,
    measuredBy:
      'platform_http_requests_total / platform_http_request_duration_seconds (service=api, non-webhook routes)',
  },
  {
    surface: 'command-execution',
    statement:
      'State-changing commands through the canonical command path succeed (business rejections are not failures) and complete promptly.',
    availabilityTarget: 0.999,
    windowDays: 30,
    latencyPercentile: 0.95,
    latencyBudgetSeconds: 1,
    measuredBy: 'platform_command_duration_seconds{status}',
  },
  {
    surface: 'webhook-ingress',
    statement:
      'Provider webhooks are accepted, persisted and acknowledged quickly; processing continues asynchronously and dead letters are the failure signal.',
    availabilityTarget: 0.999,
    windowDays: 30,
    latencyPercentile: 0.99,
    latencyBudgetSeconds: 2,
    measuredBy: 'platform_http_requests_total (webhook routes) + platform_webhook_deliveries_dead',
  },
  {
    surface: 'campaign-dispatch',
    statement:
      'A scheduled campaign batch starts dispatching close to its scheduled time and recipients do not sit claimed-but-unsent.',
    availabilityTarget: 0.995,
    windowDays: 30,
    latencyPercentile: 0.95,
    latencyBudgetSeconds: 300,
    measuredBy:
      'platform_outbox_oldest_unpublished_age_seconds + campaign recipient sent_at vs scheduled_at (analytics)',
  },
  {
    surface: 'automation-runs',
    statement:
      'Due automation runs start advancing promptly instead of accumulating as a due backlog.',
    availabilityTarget: 0.995,
    windowDays: 30,
    latencyPercentile: 0.95,
    latencyBudgetSeconds: 120,
    measuredBy:
      'platform_automation_runs_due + platform_worker_processor_duration_seconds{processor="automation-runs"}',
  },
] as const;

/** Allowed bad-event fraction, e.g. 0.001 for a 99.9% target. */
export function errorBudgetFraction(definition: SloDefinition): number {
  return 1 - definition.availabilityTarget;
}

/**
 * Burn rate: how fast the error budget is being consumed relative to
 * "exactly on target". 1 = budget lasts the whole window; 14.4 burns a
 * 30-day budget in ~2 days (the classic fast-burn page threshold).
 */
export function burnRate(definition: SloDefinition, observedErrorFraction: number): number {
  const budget = errorBudgetFraction(definition);
  if (budget <= 0) return Number.POSITIVE_INFINITY;
  return observedErrorFraction / budget;
}

/** Error fraction at which a given burn-rate alert fires. */
export function burnAlertErrorFraction(definition: SloDefinition, burn: number): number {
  return errorBudgetFraction(definition) * burn;
}

export interface BurnAlertWindow {
  readonly name: 'fast' | 'slow';
  readonly burn: number;
  readonly longWindow: string;
  readonly shortWindow: string;
  readonly severity: 'page' | 'ticket';
}

/**
 * Multi-window burn alerts (Google SRE workbook pattern, scaled to a
 * 30-day window): fast burn pages, slow burn tickets. The short window
 * confirms the burn is still happening so alerts resolve promptly.
 */
export const BURN_ALERT_WINDOWS: readonly BurnAlertWindow[] = [
  { name: 'fast', burn: 14.4, longWindow: '1h', shortWindow: '5m', severity: 'page' },
  { name: 'slow', burn: 6, longWindow: '6h', shortWindow: '30m', severity: 'ticket' },
] as const;

export function sloDefinition(surface: SloSurface): SloDefinition {
  const found = SLO_DEFINITIONS.find((definition) => definition.surface === surface);
  if (!found) throw new Error(`Unknown SLO surface "${surface}"`);
  return found;
}

/** Structural validation; returns problems, empty when the config is sound. */
export function validateSloDefinitions(
  definitions: readonly SloDefinition[] = SLO_DEFINITIONS,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const definition of definitions) {
    if (seen.has(definition.surface)) problems.push(`duplicate surface ${definition.surface}`);
    seen.add(definition.surface);
    if (!(definition.availabilityTarget > 0.9 && definition.availabilityTarget < 1))
      problems.push(`${definition.surface}: availabilityTarget must be in (0.9, 1)`);
    if (!Number.isInteger(definition.windowDays) || definition.windowDays < 1)
      problems.push(`${definition.surface}: windowDays must be a positive integer`);
    if (!(definition.latencyPercentile > 0 && definition.latencyPercentile < 1))
      problems.push(`${definition.surface}: latencyPercentile must be in (0, 1)`);
    if (!(definition.latencyBudgetSeconds > 0))
      problems.push(`${definition.surface}: latencyBudgetSeconds must be positive`);
    if (!definition.statement.trim()) problems.push(`${definition.surface}: statement is empty`);
    if (!definition.measuredBy.trim()) problems.push(`${definition.surface}: measuredBy is empty`);
  }
  for (const surface of [
    'api-reads',
    'command-execution',
    'webhook-ingress',
    'campaign-dispatch',
    'automation-runs',
  ] as const)
    if (!seen.has(surface)) problems.push(`missing surface ${surface}`);
  return problems;
}
