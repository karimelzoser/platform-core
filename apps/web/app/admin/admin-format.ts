/* Plain-word labels for the Admin Control Center page, in the active locale. */

import { enumLabel } from '../i18n/enums';
import { formatDateTime as formatLocaleDateTime, type Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

export function healthLabel(locale: Locale, status: string): string {
  if (status === 'ok') return translate(locale, 'enum.health.ok');
  if (status === 'degraded') return translate(locale, 'enum.health.degraded');
  return translate(locale, 'enum.health.unknown');
}

export function healthTone(status: string): 'success' | 'warning' | 'neutral' {
  if (status === 'ok') return 'success';
  if (status === 'degraded') return 'warning';
  return 'neutral';
}

export function memberStatusLabel(locale: Locale, status: string): string {
  return enumLabel(locale, 'memberStatus', status);
}

export function invitationStatusLabel(locale: Locale, status: string): string {
  return enumLabel(locale, 'invitationStatus', status);
}

export function connectionStatusLabel(locale: Locale, status: string): string {
  return enumLabel(locale, 'connectionStatus', status);
}

export function statusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (['ACTIVE', 'CONNECTED', 'ACCEPTED', 'HEALTHY'].includes(status)) return 'success';
  if (['PENDING', 'DEGRADED', 'SUSPENDED', 'EXPIRED'].includes(status)) return 'warning';
  if (['FAILED', 'REMOVED', 'REVOKED', 'UNHEALTHY'].includes(status)) return 'danger';
  return 'neutral';
}

export function stuckTotal(stuck: {
  openDeadLetters: number;
  deadLetterProviderActions: number;
  stuckProviderActions: number;
  failedOutboxEvents: number;
  stalePendingOutboxEvents: number;
}): number {
  return (
    stuck.openDeadLetters +
    stuck.deadLetterProviderActions +
    stuck.stuckProviderActions +
    stuck.failedOutboxEvents +
    stuck.stalePendingOutboxEvents
  );
}

/** Bounded one-line summary of already-redacted audit metadata. */
export function metadataSummary(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object') return '—';
  const entries = Object.entries(metadata as Record<string, unknown>);
  if (entries.length === 0) return '—';
  const text = entries
    .slice(0, 6)
    .map(
      ([key, value]) =>
        `${key}: ${typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '…'}`,
    )
    .join(' · ');
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

export function formatDateTime(locale: Locale, value: string | null): string {
  if (!value) return '—';
  return formatLocaleDateTime(locale, value);
}
