/* Plain words for custom data, in the active locale. */

import { enumLabel } from '../i18n/enums';
import type { Locale } from '../i18n/locale';
import { translate } from '../i18n/messages';

export const FIELD_TYPE_VALUES = [
  'text',
  'number',
  'boolean',
  'date',
  'select',
  'relation',
] as const;

export const RELATION_VALUES = ['customer', 'conversation', 'order', 'ticket'] as const;

export function fieldTypeLabel(locale: Locale, type: string): string {
  return enumLabel(locale, 'fieldType', type);
}

export function relationLabel(locale: Locale, target: string | null): string {
  if (!target) return '';
  return enumLabel(locale, 'relationTarget', target);
}

/** "Site Visit!" -> "site_visit"; falls back so the API key rule can pass. */
export function slugifyKey(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64)
    .replace(/_+$/g, '');
  if (!slug) return 'item';
  return /^[a-z]/.test(slug) ? slug : `f_${slug}`.slice(0, 64);
}

export function formatValue(locale: Locale, value: string | number | boolean | undefined): string {
  if (value === undefined) return '—';
  if (typeof value === 'boolean')
    return translate(locale, value ? 'customData.yes' : 'customData.no');
  return String(value);
}
