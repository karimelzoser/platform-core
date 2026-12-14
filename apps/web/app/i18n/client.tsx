'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { Locale } from './locale';
import { translate, translatePlural, type MessageKey, type MessageParams } from './messages';

const LocaleContext = createContext<Locale>('en');

/*
 * The server resolves the locale (cookie/profile/Accept-Language) and the
 * shell provides it here, so client components render the same language as
 * the server HTML — no flash, no mismatch.
 */
export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

export function useTranslations() {
  const locale = useLocale();
  return {
    locale,
    t: (key: MessageKey, params?: MessageParams) => translate(locale, key, params),
    tPlural: (base: string, count: number, params?: MessageParams) =>
      translatePlural(locale, base, count, params),
  };
}
