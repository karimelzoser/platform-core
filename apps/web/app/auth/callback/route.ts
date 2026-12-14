import { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_COOKIE,
  ID_COOKIE,
  REFRESH_COOKIE,
  STATE_COOKIE,
  VERIFIER_COOKIE,
  exchangeAuthorizationCode,
  oidcRuntime,
  secureCookie,
} from '../oidc';

const RETRY_COOKIE = 'platform_auth_retry';

export async function GET(request: NextRequest) {
  let runtime;
  try {
    runtime = oidcRuntime();
  } catch {
    return new NextResponse('Sign-in is not available right now.', { status: 503 });
  }

  const state = request.nextUrl.searchParams.get('state');
  const code = request.nextUrl.searchParams.get('code');
  const error = request.nextUrl.searchParams.get('error');
  const expectedState = request.cookies.get(STATE_COOKIE)?.value;
  const verifier = request.cookies.get(VERIFIER_COOKIE)?.value;

  if (error) return failure(runtime.publicOrigin, 'provider');
  if (!state || !expectedState || state !== expectedState || !code || !verifier) {
    // State cookie was overwritten (prefetch/double-click/two tabs) or lost.
    // Self-heal once: restart login; the Keycloak SSO session re-authenticates
    // silently and the fresh state matches. Capped by a short-lived cookie so
    // a genuinely broken cookie jar cannot loop.
    if (!request.cookies.get(RETRY_COOKIE)?.value) {
      const retry = NextResponse.redirect(new URL('/auth/login', runtime.publicOrigin), 303);
      retry.cookies.set(RETRY_COOKIE, '1', {
        httpOnly: true,
        sameSite: 'lax',
        secure: secureCookie(runtime),
        path: '/auth',
        maxAge: 120,
      });
      return retry;
    }
    return failure(runtime.publicOrigin, 'state');
  }

  try {
    const tokens = await exchangeAuthorizationCode(runtime, code, verifier);
    const response = NextResponse.redirect(new URL('/organizations', runtime.publicOrigin), 303);
    const baseCookie = {
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: secureCookie(runtime),
      path: '/',
    };
    response.cookies.set(AUTH_COOKIE, tokens.access_token, {
      ...baseCookie,
      maxAge: Math.max(60, tokens.expires_in),
    });
    if (tokens.refresh_token) {
      response.cookies.set(REFRESH_COOKIE, tokens.refresh_token, {
        ...baseCookie,
        maxAge: Math.max(300, tokens.refresh_expires_in ?? 1800),
      });
    }
    if (tokens.id_token) {
      response.cookies.set(ID_COOKIE, tokens.id_token, {
        ...baseCookie,
        maxAge: Math.max(60, tokens.refresh_expires_in ?? tokens.expires_in),
      });
    }
    clearTransientCookies(response);
    return response;
  } catch {
    return failure(runtime.publicOrigin, 'exchange');
  }
}

// The code is translated on the home page; never echo provider text.
function failure(origin: URL, code: 'provider' | 'state' | 'exchange') {
  const target = new URL('/', origin);
  target.searchParams.set('auth_error', code);
  const response = NextResponse.redirect(target, 303);
  clearTransientCookies(response);
  return response;
}

function clearTransientCookies(response: NextResponse): void {
  response.cookies.set(STATE_COOKIE, '', { path: '/auth', maxAge: 0 });
  response.cookies.set(VERIFIER_COOKIE, '', { path: '/auth', maxAge: 0 });
  response.cookies.set(RETRY_COOKIE, '', { path: '/auth', maxAge: 0 });
}
