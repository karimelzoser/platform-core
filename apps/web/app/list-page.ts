import type { Locale } from './i18n/locale';
import { translate, translatePlural } from './i18n/messages';

/**
 * Shared helpers for operator list pages (inbox, customers, tickets).
 * Query params are allowlisted here so a hand-edited URL can never send
 * the API a filter it would reject; the API re-validates regardless.
 */

export function enumParam<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
): T | undefined {
  return value !== undefined && allowed.includes(value as T) ? (value as T) : undefined;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidParam(value: string | undefined): string | undefined {
  return value !== undefined && UUID_PATTERN.test(value) ? value : undefined;
}

export function assigneeParam(value: string | undefined): string | undefined {
  return value === 'unassigned' ? value : uuidParam(value);
}

export function searchParam(value: string | undefined): string {
  return (value ?? '').trim().slice(0, 200);
}

export function safeOffset(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 100_000 ? parsed : 0;
}

/** Href for the same list with a different offset, keeping active filters. */
export function listPageHref(path: string, filters: object, offset: number): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(filters as Record<string, string | undefined>)) {
    if (value) parameters.set(key, value);
  }
  if (offset > 0) parameters.set('offset', String(offset));
  const query = parameters.toString();
  return query ? `${path}?${query}` : path;
}

/** "Showing 26–50 of 137" — explicit, never silent truncation. */
export function showingLabel(
  offset: number,
  shown: number,
  total: number,
  locale: Locale = 'en',
): string {
  if (total === 0) return translate(locale, 'common.noResults');
  if (shown === 0) return translatePlural(locale, 'common.resultsEmptyPage', total);
  return translate(locale, 'common.showing', {
    from: offset + 1,
    to: offset + shown,
    total,
  });
}

export function hasActiveFilters(filters: object): boolean {
  return Object.values(filters as Record<string, string | undefined>).some(
    (value) => value !== undefined && value !== '',
  );
}
