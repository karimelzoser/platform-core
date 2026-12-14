import { NextRequest, NextResponse } from 'next/server';
import {
  STATE_COOKIE,
  VERIFIER_COOKIE,
  authorizationUrl,
  oidcRuntime,
  randomOpaque,
  secureCookie,
} from '../oidc';

export function GET(request: NextRequest) {
  // Prefetching /auth/login must never mint OIDC state: each prefetch would
  // overwrite the state/verifier cookies and break the real sign-in callback
  // with "Authentication state could not be verified."
  if (
    request.headers.get('next-router-prefetch') === '1' ||
    request.headers.get('sec-purpose')?.includes('prefetch') ||
    request.headers.get('purpose') === 'prefetch' ||
    request.nextUrl.searchParams.has('_rsc')
  ) {
    return new NextResponse(null, { status: 204 });
  }
  if (process.env.APP_ENV === 'development') {
    return NextResponse.redirect(
      new URL('/preview-login', process.env.APP_PUBLIC_URL ?? 'http://localhost:3000'),
    );
  }
  try {
    const runtime = oidcRuntime();
    const state = randomOpaque();
    const verifier = randomOpaque(48);
    const response = NextResponse.redirect(authorizationUrl(runtime, state, verifier), 303);
    const cookie = {
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: secureCookie(runtime),
      path: '/auth',
      maxAge: 600,
    };
    response.cookies.set(STATE_COOKIE, state, cookie);
    response.cookies.set(VERIFIER_COOKIE, verifier, cookie);
    return response;
  } catch {
    return new NextResponse('Production identity is not configured.', { status: 503 });
  }
}
