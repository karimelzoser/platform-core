/* Plain-word labels for the Developer Platform page, in the active locale. */

import { formatDateTime as formatLocaleDateTime, type Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

export function keyStateLabel(locale: Locale, state: string): string {
  if (state === 'active') return translate(locale, 'developers.keyState.active');
  if (state === 'revoked') return translate(locale, 'developers.keyState.revoked');
  if (state === 'expired') return translate(locale, 'developers.keyState.expired');
  return translate(locale, 'developers.keyState.unknown');
}

export function keyStateTone(state: string): 'success' | 'danger' | 'warning' | 'info' {
  if (state === 'active') return 'success';
  if (state === 'revoked') return 'danger';
  if (state === 'expired') return 'warning';
  return 'info';
}

export function subscriptionStatusLabel(locale: Locale, status: string): string {
  if (status === 'active') return translate(locale, 'developers.subscription.active');
  if (status === 'disabled') return translate(locale, 'developers.subscription.disabled');
  return translate(locale, 'developers.subscription.unknown');
}

export function deliveryStatusLabel(locale: Locale, status: string): string {
  if (status === 'delivered') return translate(locale, 'developers.delivery.delivered');
  if (status === 'pending') return translate(locale, 'developers.delivery.pending');
  if (status === 'dead') return translate(locale, 'developers.delivery.dead');
  return translate(locale, 'developers.delivery.unknown');
}

export function deliveryStatusTone(status: string): 'success' | 'danger' | 'warning' | 'info' {
  if (status === 'delivered') return 'success';
  if (status === 'dead') return 'danger';
  if (status === 'pending') return 'warning';
  return 'info';
}

export function formatDateTime(locale: Locale, value: string | null): string {
  if (!value) return '—';
  return formatLocaleDateTime(locale, value);
}

export function formatLatency(locale: Locale, value: number | null): string {
  return value === null ? '—' : translate(locale, 'developers.latencyMs', { count: value });
}
