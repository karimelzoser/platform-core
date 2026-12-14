import type { Metadata } from 'next';
import Link from 'next/link';
import { platformRequest } from '../campaigns/platform-api';
import type { Locale } from '../i18n/locale';
import { translate, translatePlural, type MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  EmptyState,
  MetricCard,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import {
  categoryLabel,
  PERIOD_OPTIONS,
  barHeights,
  formatCount,
  formatDelta,
  formatMetricTotal,
  formatMoneyMinor,
  parsePeriod,
  periodRange,
  type MetricView,
} from './analytics-format';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: t('analytics.metaTitle') };
}
export const dynamic = 'force-dynamic';

interface UsageMeter {
  meterKey: string;
  unit: string;
  quantity: number;
  deltaPercent: number | null;
  recordCount: number;
  costByCurrency: readonly {
    currency: string;
    estimatedMinor: number;
    finalizedMinor: number;
  }[];
}

interface RoiLine {
  source: string;
  labelEn: string;
  currency: string;
  amountMinor: number;
  recordCount: number;
  estimate?: boolean;
}

interface Overview {
  range: { from: string; to: string; granularity: string };
  metrics: readonly MetricView[];
  usageByMeter: readonly UsageMeter[];
  roi: {
    status: 'ok' | 'insufficient_data';
    reasons: readonly string[];
    methodEn: string;
    costLines: readonly RoiLine[];
    outcomeLines: readonly RoiLine[];
    uncostedUsageRecords: number;
    byCurrency: readonly {
      currency: string;
      totalCostMinor: number;
      attributedValueMinor: number;
      netMinor: number;
      valuePerCost: number | null;
    }[];
  };
}

const HEADLINE_KEYS = [
  'conversations.started',
  'tickets.resolved',
  'tickets.first_response_minutes',
  'orders.placed',
  'orders.value',
  'campaigns.delivered',
  'automation.runs',
  'ai.operator_runs',
] as const;

const CHART_KEYS = [
  'orders.placed',
  'conversations.started',
  'messages.inbound',
  'campaigns.sent',
  'automation.runs',
] as const;

interface PageProps {
  searchParams: Promise<{ period?: string; chart?: string }>;
}

export default async function AnalyticsPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { period: periodParam, chart: chartParam } = await searchParams;
  const period = parsePeriod(periodParam);
  const range = periodRange(period, new Date());
  const result = await platformRequest<Overview>(
    `/v1/analytics/overview?from=${range.from}&to=${range.to}&granularity=${range.granularity}`,
  );
  if (result.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('analytics.unavailableTitle')}
          description={t('analytics.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const overview = result.data;
  const byKey = new Map(overview.metrics.map((metric) => [metric.key, metric]));
  const headline = HEADLINE_KEYS.map((key) => byKey.get(key)).filter(
    (metric): metric is MetricView => metric !== undefined,
  );
  const chartKey = (CHART_KEYS as readonly string[]).includes(chartParam ?? '')
    ? (chartParam as string)
    : 'orders.placed';
  const chartMetric = byKey.get(chartKey);
  const categories = [...new Set(overview.metrics.map((metric) => metric.category))];
  const nothingRecorded = overview.metrics.every((metric) => metric.sampleSize === 0);
  const roi = overview.roi;

  return (
    <PageShell aria-labelledby="analytics-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('analytics.eyebrow')}
          title={<span id="analytics-title">{t('analytics.title')}</span>}
          description={t('analytics.description')}
        />

        <div className="identity-actions-row" role="group" aria-label={t('analytics.period')}>
          {PERIOD_OPTIONS.map((value) => (
            <Link
              key={value}
              className={
                Number(value) === period
                  ? 'ds-button ds-button--primary'
                  : 'ds-button ds-button--secondary'
              }
              href={`/analytics?period=${value}&chart=${chartKey}`}
            >
              {t(`analytics.period.${value}` as MessageKey)}
            </Link>
          ))}
        </div>

        {nothingRecorded ? (
          <EmptyState
            title={t('analytics.emptyTitle')}
            description={t('analytics.emptyDescription')}
          />
        ) : null}

        <div className="ds-metric-grid">
          {headline.map((metric) => (
            <MetricCard
              key={metric.key}
              label={metricName(locale, metric)}
              value={formatMetricTotal(locale, metric)}
              detail={`${formatDelta(locale, metric.deltaPercent)} · ${translatePlural(locale, 'analytics.recordedCount', metric.sampleSize)}`}
            />
          ))}
        </div>

        {chartMetric ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{t('analytics.trendEyebrow')}</p>
                  <h2>{metricName(locale, chartMetric)}</h2>
                </div>
              </div>
              <div
                className="identity-actions-row"
                role="group"
                aria-label={t('analytics.chartMetric')}
              >
                {CHART_KEYS.map((key) => {
                  const option = byKey.get(key);
                  if (!option) return null;
                  return (
                    <Link
                      key={key}
                      className={
                        key === chartKey
                          ? 'ds-button ds-button--primary'
                          : 'ds-button ds-button--secondary'
                      }
                      href={`/analytics?period=${String(period)}&chart=${key}`}
                    >
                      {metricName(locale, option)}
                    </Link>
                  );
                })}
              </div>
              <BarChart locale={locale} metric={chartMetric} />
            </Stack>
          </SurfaceCard>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('analytics.roiEyebrow')}</p>
                <h2>{t('analytics.roiTitle')}</h2>
              </div>
              {roi.status === 'ok' ? (
                <StatusBadge tone="success">{t('analytics.roiRecorded')}</StatusBadge>
              ) : (
                <StatusBadge tone="warning">{t('analytics.roiNotEnough')}</StatusBadge>
              )}
            </div>
            {roi.status === 'insufficient_data' ? (
              <Stack gap="compact">
                {roi.reasons.map((reason) => (
                  <p key={reason}>{reason}</p>
                ))}
                <p>{t('analytics.roiRatioNote')}</p>
              </Stack>
            ) : (
              <div className="ds-metric-grid">
                {roi.byCurrency.map((entry) => (
                  <MetricCard
                    key={entry.currency}
                    label={t('analytics.roiPerCost', { currency: entry.currency })}
                    value={entry.valuePerCost === null ? '—' : `${entry.valuePerCost.toFixed(2)}×`}
                    detail={t('analytics.roiDetail', {
                      attributed: formatMoneyMinor(
                        locale,
                        entry.attributedValueMinor,
                        entry.currency,
                      ),
                      cost: formatMoneyMinor(locale, entry.totalCostMinor, entry.currency),
                      net: formatMoneyMinor(locale, entry.netMinor, entry.currency),
                    })}
                  />
                ))}
              </div>
            )}
            <RoiLines
              locale={locale}
              title={t('analytics.recordedCost')}
              lines={roi.costLines}
              empty={t('analytics.noCostRecorded')}
            />
            <RoiLines
              locale={locale}
              title={t('analytics.recordedOutcomes')}
              lines={roi.outcomeLines}
              empty={t('analytics.noOutcomes')}
            />
            {roi.uncostedUsageRecords > 0 ? (
              <p>{translatePlural(locale, 'analytics.uncosted', roi.uncostedUsageRecords)}</p>
            ) : null}
            <p>{roi.methodEn}</p>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('analytics.usageEyebrow')}</p>
                <h2>{t('analytics.usageTitle')}</h2>
              </div>
            </div>
            {overview.usageByMeter.length ? (
              <ul>
                {overview.usageByMeter.map((meter) => (
                  <li key={`${meter.meterKey}-${meter.unit}`}>
                    <strong>{meter.meterKey}</strong> — {formatCount(locale, meter.quantity)}{' '}
                    {meter.unit}
                    {' · '}
                    {formatDelta(locale, meter.deltaPercent)}
                    {meter.costByCurrency.length
                      ? ` · ${t('analytics.usageCost', {
                          amount: meter.costByCurrency
                            .map((cost) =>
                              formatMoneyMinor(
                                locale,
                                cost.estimatedMinor + cost.finalizedMinor,
                                cost.currency,
                              ),
                            )
                            .join(' · '),
                        })}`
                      : ` · ${t('analytics.usageNoCost')}`}
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                title={t('analytics.noUsageTitle')}
                description={t('analytics.noUsageDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        {categories.map((category) => (
          <SurfaceCard key={category}>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{categoryLabel(locale, category)}</p>
                </div>
              </div>
              <div className="ds-metric-grid">
                {overview.metrics
                  .filter((metric) => metric.category === category)
                  .map((metric) => (
                    <MetricCard
                      key={metric.key}
                      label={`${metricName(locale, metric)}${metric.estimate ? t('analytics.estimateSuffix') : ''}`}
                      value={formatMetricTotal(locale, metric)}
                      detail={`${formatDelta(locale, metric.deltaPercent)} · ${metric.descriptionEn}`}
                    />
                  ))}
              </div>
            </Stack>
          </SurfaceCard>
        ))}
      </Stack>
    </PageShell>
  );
}

function metricName(locale: Locale, metric: MetricView): string {
  return locale === 'ar' ? metric.nameAr : metric.nameEn;
}

function RoiLines({
  locale,
  title,
  lines,
  empty,
}: {
  locale: Locale;
  title: string;
  lines: readonly RoiLine[];
  empty: string;
}) {
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  return (
    <Stack gap="compact">
      <h3>{title}</h3>
      {lines.length ? (
        <ul>
          {lines.map((line) => (
            <li key={`${line.source}-${line.currency}`}>
              {line.labelEn}
              {line.estimate ? t('analytics.estimateSuffix') : ''} —{' '}
              {t('analytics.roiLine', {
                amount: formatMoneyMinor(locale, line.amountMinor, line.currency),
                count: line.recordCount,
              })}
            </li>
          ))}
        </ul>
      ) : (
        <p>{empty}</p>
      )}
    </Stack>
  );
}

function BarChart({ locale, metric }: { locale: Locale; metric: MetricView }) {
  const heights = barHeights(metric.series);
  const width = Math.max(metric.series.length * 18, 180);
  const height = 120;
  const barWidth = width / Math.max(metric.series.length, 1);
  const hasData = metric.series.some((point) => point.value !== null && point.value > 0);
  if (!hasData)
    return (
      <EmptyState
        title={translate(locale, 'analytics.chartEmptyTitle')}
        description={translate(locale, 'analytics.chartEmptyDescription')}
      />
    );
  return (
    <svg
      role="img"
      aria-label={translate(locale, 'analytics.chartAria', {
        name: metricName(locale, metric),
        points: metric.series
          .map(
            (point) =>
              `${point.bucketStart.slice(0, 10)} ${String(point.value ?? translate(locale, 'analytics.noDataShort'))}`,
          )
          .join(', '),
      })}
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
    >
      {metric.series.map((point, index) => {
        const barHeight = heights.at(index);
        if (barHeight === null || barHeight === undefined) return null;
        const rendered = Math.max(barHeight, point.value ? 2 : 0);
        return (
          <rect
            key={point.bucketStart}
            x={index * barWidth + 1}
            y={height - (rendered / 100) * height}
            width={Math.max(barWidth - 2, 1)}
            height={(rendered / 100) * height}
            fill="currentColor"
          >
            <title>{`${point.bucketStart.slice(0, 10)}: ${String(point.value ?? translate(locale, 'analytics.noDataShort'))}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}
