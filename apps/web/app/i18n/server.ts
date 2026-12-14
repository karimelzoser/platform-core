import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import { identityRequest } from '../identity-api';
import { LOCALE_COOKIE, resolveLocale, toLocale, type Locale } from './locale';
import { translator } from './messages';

/*
 * Server-side locale for the current request: toggle cookie, then the
 * signed-in profile language, then Accept-Language (see resolveLocale).
 * The profile is only fetched when there is no cookie choice, and React
 * cache() dedupes it across layout + page within one request, so the shell
 * and the page can never disagree on language.
 */
const profileLocale = cache(async (): Promise<string | null> => {
  const profile = await identityRequest<{ locale?: string }>('/v1/identity/profile', {
    tenant: false,
  });
  return profile.kind === 'success' ? (profile.data.locale ?? null) : null;
});

export async function getLocale(): Promise<Locale> {
  const [store, headerStore] = await Promise.all([cookies(), headers()]);
  const cookie = store.get(LOCALE_COOKIE)?.value;
  const signedIn = Boolean(store.get('platform_access_token')?.value);
  const profile = !toLocale(cookie) && signedIn ? await profileLocale() : null;
  return resolveLocale({
    cookie,
    profile,
    acceptLanguage: headerStore.get('accept-language'),
  });
}

/** Locale + bound translator for a server component in one call. */
export async function getTranslations() {
  const locale = await getLocale();
  return { locale, t: translator(locale) };
}
