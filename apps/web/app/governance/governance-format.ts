/* Plain-word labels for the Data Governance page, in the active locale. */

import { formatDateTime as formatLocaleDateTime, type Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

export function categoryLabel(locale: Locale, category: string): string {
  switch (category) {
    case 'pii':
      return translate(locale, 'governance.category.pii');
    case 'financial':
      return translate(locale, 'governance.category.financial');
    case 'content':
      return translate(locale, 'governance.category.content');
    default:
      return translate(locale, 'governance.category.operational');
  }
}

export function retentionLabel(locale: Locale, retentionClass: string): string {
  switch (retentionClass) {
    case 'messages':
      return translate(locale, 'governance.retentionClass.messages');
    case 'audit':
      return translate(locale, 'governance.retentionClass.audit');
    case 'usage':
      return translate(locale, 'governance.retentionClass.usage');
    case 'operator_runs':
      return translate(locale, 'governance.retentionClass.operatorRuns');
    case 'webhook_deliveries':
      return translate(locale, 'governance.retentionClass.webhookDeliveries');
    case 'exports':
      return translate(locale, 'governance.retentionClass.exports');
    case 'invoices':
      return translate(locale, 'governance.retentionClass.invoices');
    default:
      return translate(locale, 'governance.retentionClass.keep');
  }
}

export function policyStateLabel(
  locale: Locale,
  enabled: boolean,
  retainDays: number | null,
): string {
  if (!enabled || retainDays === null) return translate(locale, 'governance.keepForever');
  return translate(locale, 'governance.policyDeleteAfter', { days: retainDays });
}

export function formatDateTime(locale: Locale, value: string | null): string {
  if (!value) return '—';
  return formatLocaleDateTime(locale, value);
}

export function totalCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}
