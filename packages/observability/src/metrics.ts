/**
 * Minimal Prometheus text exposition registry (queue item 20). No vendor
 * dependency: counters, gauges and histograms rendered in the standard
 * 0.0.4 text format a Prometheus scrape (or any compatible collector)
 * reads. Label safety is enforced here, not by convention: tenant/user/
 * customer-identifying label names are refused, and label values that
 * look like UUIDs, emails or long digit runs collapse to "other", so a
 * caller bug cannot create per-tenant series (cardinality + privacy).
 */

export type MetricLabels = Readonly<Record<string, string>>;

const FORBIDDEN_LABEL =
  /tenant|user|customer|actor|email|phone|name|id$|_id$|uuid|token|secret|ip$|address/iu;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const EMAIL_VALUE = /@/u;
const LONG_DIGITS = /^\d{7,}$/u;
const MAX_LABEL_VALUE_LENGTH = 64;
const MAX_SERIES_PER_METRIC = 500;

export function safeLabelValue(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_LABEL_VALUE_LENGTH ||
    UUID_VALUE.test(value) ||
    EMAIL_VALUE.test(value) ||
    LONG_DIGITS.test(value)
  ) {
    return 'other';
  }
  return value.replace(/[^A-Za-z0-9_./:-]/gu, '_');
}

function labelKey(labels: MetricLabels): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}="${safeLabelValue(labels[name] ?? '')}"`)
    .join(',');
}

function assertLabelsAllowed(labels: MetricLabels): void {
  for (const name of Object.keys(labels)) {
    if (FORBIDDEN_LABEL.test(name)) {
      throw new Error(`Metric label "${name}" is forbidden: no identifying labels`);
    }
  }
}

interface CounterSeries {
  labels: MetricLabels;
  value: number;
}

interface HistogramSeries {
  labels: MetricLabels;
  buckets: number[];
  sum: number;
  count: number;
}

export const DEFAULT_DURATION_BUCKETS_SECONDS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

export class MetricsRegistry {
  private readonly counters = new Map<string, Map<string, CounterSeries>>();
  private readonly gauges = new Map<string, Map<string, CounterSeries>>();
  private readonly histograms = new Map<string, Map<string, HistogramSeries>>();
  private readonly help = new Map<string, string>();
  private readonly startedAtMs: number;

  public constructor(
    private readonly service: string,
    nowMs: number = Date.now(),
  ) {
    this.startedAtMs = nowMs;
  }

  public describe(name: string, help: string): void {
    this.help.set(name, help);
  }

  public increment(name: string, labels: MetricLabels = {}, amount = 1): void {
    assertLabelsAllowed(labels);
    const series = this.seriesFor(this.counters, name, labels, () => ({ labels, value: 0 }));
    series.value += amount;
  }

  public setGauge(name: string, value: number, labels: MetricLabels = {}): void {
    assertLabelsAllowed(labels);
    const series = this.seriesFor(this.gauges, name, labels, () => ({ labels, value: 0 }));
    series.value = value;
  }

  public observeDurationSeconds(name: string, seconds: number, labels: MetricLabels = {}): void {
    assertLabelsAllowed(labels);
    const series = this.seriesFor(this.histograms, name, labels, () => ({
      labels,
      buckets: DEFAULT_DURATION_BUCKETS_SECONDS.map(() => 0),
      sum: 0,
      count: 0,
    }));
    series.sum += seconds;
    series.count += 1;
    DEFAULT_DURATION_BUCKETS_SECONDS.forEach((bound, index) => {
      if (seconds <= bound) series.buckets[index] = (series.buckets[index] ?? 0) + 1;
    });
  }

  private seriesFor<T extends { labels: MetricLabels }>(
    store: Map<string, Map<string, T>>,
    name: string,
    labels: MetricLabels,
    create: () => T,
  ): T {
    let byKey = store.get(name);
    if (!byKey) {
      byKey = new Map();
      store.set(name, byKey);
    }
    const key = labelKey(labels);
    let series = byKey.get(key);
    if (!series) {
      // Bounded cardinality: past the cap new label sets fold into one
      // overflow series instead of growing memory without limit.
      const overflowKey = 'overflow="true"';
      if (byKey.size >= MAX_SERIES_PER_METRIC && key !== overflowKey) {
        return this.seriesFor(store, name, { overflow: 'true' }, create);
      }
      series = create();
      byKey.set(key, series);
    }
    return series;
  }

  /** Prometheus text exposition, including process uptime/memory. */
  public render(nowMs: number = Date.now()): string {
    const lines: string[] = [];
    const emit = (name: string, type: string, body: string[]): void => {
      lines.push(`# HELP ${name} ${this.help.get(name) ?? name}`);
      lines.push(`# TYPE ${name} ${type}`);
      lines.push(...body);
    };
    for (const [name, byKey] of [...this.counters].sort()) {
      emit(
        name,
        'counter',
        [...byKey.values()].map(
          (series) => `${name}${formatLabels(series.labels, this.service)} ${String(series.value)}`,
        ),
      );
    }
    for (const [name, byKey] of [...this.gauges].sort()) {
      emit(
        name,
        'gauge',
        [...byKey.values()].map(
          (series) => `${name}${formatLabels(series.labels, this.service)} ${String(series.value)}`,
        ),
      );
    }
    for (const [name, byKey] of [...this.histograms].sort()) {
      const body: string[] = [];
      for (const series of byKey.values()) {
        DEFAULT_DURATION_BUCKETS_SECONDS.forEach((bound, index) => {
          body.push(
            `${name}_bucket${formatLabels({ ...series.labels, le: String(bound) }, this.service)} ${String(series.buckets[index] ?? 0)}`,
          );
        });
        body.push(
          `${name}_bucket${formatLabels({ ...series.labels, le: '+Inf' }, this.service)} ${String(series.count)}`,
        );
        body.push(`${name}_sum${formatLabels(series.labels, this.service)} ${String(series.sum)}`);
        body.push(
          `${name}_count${formatLabels(series.labels, this.service)} ${String(series.count)}`,
        );
      }
      emit(name, 'histogram', body);
    }
    const memory = process.memoryUsage();
    emit('platform_process_uptime_seconds', 'gauge', [
      `platform_process_uptime_seconds{service="${this.service}"} ${String(Math.max(0, (nowMs - this.startedAtMs) / 1000))}`,
    ]);
    emit('platform_process_resident_memory_bytes', 'gauge', [
      `platform_process_resident_memory_bytes{service="${this.service}"} ${String(memory.rss)}`,
    ]);
    emit('platform_process_heap_used_bytes', 'gauge', [
      `platform_process_heap_used_bytes{service="${this.service}"} ${String(memory.heapUsed)}`,
    ]);
    return `${lines.join('\n')}\n`;
  }
}

function formatLabels(labels: MetricLabels, service: string): string {
  const all: Record<string, string> = { service, ...labels };
  const rendered = Object.keys(all)
    .sort()
    .map(
      (name) => `${name}="${name === 'le' ? (all[name] ?? '') : safeLabelValue(all[name] ?? '')}"`,
    )
    .join(',');
  return `{${rendered}}`;
}

/**
 * Coarse route group for RED metrics: /v1/<first segment>, else the first
 * segment, else "root". Raw paths (with ids) never become label values.
 */
export function routeGroup(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  const first = segments[0];
  if (!first) return 'root';
  if (first === 'v1' && segments[1]) return `v1/${safeLabelValue(segments[1])}`;
  return safeLabelValue(first);
}

export function statusClass(statusCode: number): string {
  return `${String(Math.floor(statusCode / 100))}xx`;
}
