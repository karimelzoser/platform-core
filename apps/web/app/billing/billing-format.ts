/* Plain-word billing helpers, in the active locale. */

import { formatMoneyMinor, type Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

export function invoiceStatusTone(
  status: string,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'issued':
      return 'info';
    case 'paid':
      return 'success';
    case 'void':
      return 'danger';
    default:
      return 'neutral';
  }
}

/** Plain words for what happens past the included quantity. */
export function policyLabel(
  locale: Locale,
  policy: string,
  overagePriceMinor: number | null,
  currency: string,
): string {
  if (policy === 'hard_stop') return translate(locale, 'billing.policy.hardStop');
  if (overagePriceMinor === null) return translate(locale, 'billing.policy.extraAllowed');
  return translate(locale, 'billing.policy.extraCharged', {
    price: formatMoneyMinor(locale, overagePriceMinor, currency),
  });
}

/** Bar width percent, clamped so overage never breaks the layout. */
export function quotaBarPercent(percentUsed: number | null): number {
  if (percentUsed === null || Number.isNaN(percentUsed)) return 0;
  return Math.min(100, Math.max(0, percentUsed));
}
