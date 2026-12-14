/*
 * Locale primitives: resolution, direction, and Intl formatting.
 * Pure functions only — cookie/header reading lives in ./server.ts and the
 * client toggle in ./language-toggle.tsx, so this file is unit-testable and
 * importable from server and client components alike.
 */

export const LOCALES = ['en', 'ar'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';

/** Cookie the language toggle writes; read on the server for SSR lang/dir. */
export const LOCALE_COOKIE = 'platform_locale';

/** Pre-i18n localStorage key, kept in sync so old previews do not flip back. */
export const LEGACY_LOCALE_STORAGE_KEY = 'platform.preview.display-locale';

export function isLocale(value: string | null | undefined): value is Locale {
  return value === 'en' || value === 'ar';
}

/**
 * Normalise a stored preference such as "ar", "ar-EG", "en_US" to a supported
 * locale. Returns undefined for anything unsupported (e.g. "fr").
 */
export function toLocale(value: string | null | undefined): Locale | undefined {
  if (!value) return undefined;
  const primary = value.trim().toLowerCase().split(/[-_]/u)[0];
  return isLocale(primary) ? primary : undefined;
}

export function directionFor(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

/**
 * Resolution order: explicit toggle cookie, then the signed-in profile
 * language, then the browser Accept-Language header, then English.
 * The cookie wins over the profile so the toggle always takes effect
 * immediately, even before the profile preference is updated in Settings.
 */
export function resolveLocale(input: {
  cookie?: string | null | undefined;
  profile?: string | null | undefined;
  acceptLanguage?: string | null | undefined;
}): Locale {
  return (
    toLocale(input.cookie) ??
    toLocale(input.profile) ??
    localeFromAcceptLanguage(input.acceptLanguage) ??
    DEFAULT_LOCALE
  );
}

/** First supported language in an Accept-Language header, honouring q order. */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale | undefined {
  if (!header) return undefined;
  const candidates = header
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const qParam = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
      const quality = qParam ? Number(qParam.slice(2)) : 1;
      return { tag: tag ?? '', quality: Number.isFinite(quality) ? quality : 0, index };
    })
    .filter((candidate) => candidate.tag && candidate.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  for (const candidate of candidates) {
    const locale = toLocale(candidate.tag);
    if (locale) return locale;
  }
  return undefined;
}

/*
 * BCP-47 tags for Intl. Arabic uses ar-EG (the product's first market) with
 * Latin digits: Egyptian business tools overwhelmingly show 0-9, and Latin
 * digits stay readable next to phone numbers, amounts, and IDs in RTL text.
 */
const INTL_TAGS: Record<Locale, string> = {
  en: 'en-GB',
  ar: 'ar-EG-u-nu-latn',
};

export function intlTag(locale: Locale): string {
  return INTL_TAGS[locale];
}

export function formatNumber(locale: Locale, value: number): string {
  return new Intl.NumberFormat(intlTag(locale)).format(value);
}

export function formatDate(locale: Locale, value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return '—';
  return new Intl.DateTimeFormat(intlTag(locale), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

export function formatDateTime(locale: Locale, value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return '—';
  return new Intl.DateTimeFormat(intlTag(locale), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/** Money is stored in minor units everywhere in the platform. */
export function formatMoneyMinor(locale: Locale, minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat(intlTag(locale), { style: 'currency', currency }).format(
      minor / 100,
    );
  } catch {
    // Unknown currency code from data: show the plain amount and code.
    return `${formatNumber(locale, minor / 100)} ${currency}`;
  }
}

/** CLDR plural category for a count, e.g. Arabic zero/one/two/few/many/other. */
export function pluralCategory(locale: Locale, count: number): Intl.LDMLPluralRule {
  return new Intl.PluralRules(intlTag(locale)).select(count);
}
