'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useLocale, useTranslations } from './client';
import {
  directionFor,
  LEGACY_LOCALE_STORAGE_KEY,
  LOCALE_COOKIE,
  LOCALES,
  type Locale,
} from './locale';

/*
 * Language switch. Writes the locale cookie (read by the server on the next
 * render, so lang/dir and every migrated string switch together), keeps the
 * legacy localStorage key in sync, flips dir/lang immediately, then refreshes
 * the route so server components re-render in the new language.
 * Language names are endonyms — always shown in their own language.
 */
const LANGUAGE_NAMES: Record<Locale, string> = {
  en: 'English',
  ar: 'العربية',
};

export function LanguageToggle() {
  const locale = useLocale();
  const { t } = useTranslations();
  const router = useRouter();

  // One-time migration: a choice saved by the old direction-only toggle
  // (localStorage, no cookie) becomes a real locale cookie.
  useEffect(() => {
    const hasCookie = document.cookie
      .split(';')
      .some((part) => part.trim().startsWith(`${LOCALE_COOKIE}=`));
    if (hasCookie) return;
    const saved = window.localStorage.getItem(LEGACY_LOCALE_STORAGE_KEY);
    if ((saved === 'ar' || saved === 'en') && saved !== locale) {
      persistLocale(saved);
      router.refresh();
    }
    // Runs once on mount by design; locale/router are stable for this.
  }, []);

  function selectLocale(next: Locale) {
    if (next === locale) return;
    persistLocale(next);
    document.documentElement.lang = next;
    document.documentElement.dir = directionFor(next);
    router.refresh();
  }

  return (
    <div className="language-toggle" role="group" aria-label={t('common.language')}>
      {LOCALES.map((option) => (
        <button
          aria-pressed={locale === option}
          key={option}
          lang={option}
          onClick={() => {
            selectLocale(option);
          }}
          type="button"
        >
          {LANGUAGE_NAMES[option]}
        </button>
      ))}
    </div>
  );
}

function persistLocale(locale: Locale) {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${String(60 * 60 * 24 * 365)}; SameSite=Lax${secure}`;
  window.localStorage.setItem(LEGACY_LOCALE_STORAGE_KEY, locale);
}
