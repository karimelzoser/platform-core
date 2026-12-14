/** Plain-word labels for the AI operators workspace, in the active locale. */

import type { Locale } from '../i18n/locale';
import { translate, type MessageKey } from '../i18n/messages';

export const OPERATOR_MODES = ['OFF', 'SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY'] as const;

const MODE_KEYS: Record<string, MessageKey> = {
  OFF: 'operators.mode.off',
  SUGGEST: 'operators.mode.suggest',
  APPROVE_EACH: 'operators.mode.approveEach',
  AUTO_WITHIN_POLICY: 'operators.mode.autoWithinPolicy',
};

const MODE_DESCRIPTION_KEYS: Record<string, MessageKey> = {
  SUGGEST: 'operators.modeDescription.suggest',
  APPROVE_EACH: 'operators.modeDescription.approveEach',
  AUTO_WITHIN_POLICY: 'operators.modeDescription.autoWithinPolicy',
};

const RUN_STATUS_KEYS: Record<string, MessageKey> = {
  suggested: 'operators.runStatus.suggested',
  awaiting_approval: 'operators.runStatus.awaitingApproval',
  executed: 'operators.runStatus.executed',
  completed_no_action: 'operators.runStatus.answered',
  handed_over: 'operators.runStatus.handedOver',
  blocked: 'operators.runStatus.blocked',
  failed: 'operators.runStatus.failed',
};

export function modeLabel(locale: Locale, mode: string): string {
  const key = MODE_KEYS[mode];
  if (key) return translate(locale, key);
  return locale === 'ar' ? translate(locale, 'approvals.resource.unknown') : mode;
}

export function modeDescription(locale: Locale, mode: string): string {
  return translate(locale, MODE_DESCRIPTION_KEYS[mode] ?? 'operators.modeDescription.off');
}

export function runStatusLabel(locale: Locale, status: string): string {
  const key = RUN_STATUS_KEYS[status];
  if (key) return translate(locale, key);
  return locale === 'ar' ? translate(locale, 'approvals.resource.unknown') : status;
}

export function runStatusTone(
  status: string,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'executed':
    case 'completed_no_action':
      return 'success';
    case 'awaiting_approval':
    case 'suggested':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'handed_over':
    case 'blocked':
      return 'info';
    default:
      return 'neutral';
  }
}

export function gatewayLabel(
  locale: Locale,
  gateway: { configured: boolean; fake: boolean },
): string {
  if (gateway.fake) return translate(locale, 'operators.gateway.fake');
  if (!gateway.configured) return translate(locale, 'operators.gateway.notConfigured');
  return translate(locale, 'operators.gateway.connected');
}
