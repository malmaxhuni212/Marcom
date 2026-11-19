import { NextResponse } from 'next/server';
import { isLoopbackHostname } from '@/auth/access-config';
import { getAuthConfiguration } from '@/auth/config';
import { getAuthCookieConfiguration, setAuthCookies } from '@/auth/cookies';
import {
  authenticateOrRegisterGoogleUser,
  exchangeGoogleCodeAndFetchProfile,
  getGoogleOAuthConfig,
  verifyGoogleOAuthState,
} from '@/auth/google';
import { createSession } from '@/auth/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function resolveSafeReturnOrigin(candidateOrigin: string | undefined, requestUrl: URL): string {
  const configuredOrigin = process.env.APP_ORIGIN?.trim();
  const isSharedOrProd =
    process.env.APP_ACCESS_MODE === 'shared' || process.env.NODE_ENV === 'production';

  if (isSharedOrProd && configuredOrigin) {
    try {
      return new URL(configuredOrigin).origin;
    } catch {
      // Fall through if APP_ORIGIN is malformed
    }
  }

  const fallbackOrigin = configuredOrigin || requestUrl.origin;
  if (!candidateOrigin) return fallbackOrigin;

  try {
    const candidateUrl = new URL(candidateOrigin);
    if (configuredOrigin && candidateUrl.origin === new URL(configuredOrigin).origin) {
      return candidateUrl.origin;
    }
    if (candidateUrl.origin === requestUrl.origin) {
      return candidateUrl.origin;
    }
    if (
      isLoopbackHostname(candidateUrl.hostname) &&
      isLoopbackHostname(requestUrl.hostname)
    ) {
      return candidateUrl.origin;
    }
  } catch {
    // Ignore malformed returnOrigin
  }
  return fallbackOrigin;
}

function safeReturnTo(value: string | undefined): string {
  return value && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');

  const stateCheck = verifyGoogleOAuthState(state);
  const baseOrigin = resolveSafeReturnOrigin(stateCheck.returnOrigin, url);

  if (oauthError) {
    return NextResponse.redirect(
      new URL(
        `/login?error=${encodeURIComponent(`Google sign-in was cancelled (${oauthError}).`)}`,
        baseOrigin,
      ),
    );
  }

  if (!code || !stateCheck.valid) {
    return NextResponse.redirect(
      new URL(
        `/login?error=${encodeURIComponent(
          stateCheck.error || 'Google sign-in session expired. Please try again.',
        )}`,
        baseOrigin,
      ),
    );
  }

  try {
    const host =
      req.headers.get('x-forwarded-host') ||
      req.headers.get('host') ||
      url.host ||
      '127.0.0.1:3000';
    const proto =
      req.headers.get('x-forwarded-proto') ||
      (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
    const googleConfig = getGoogleOAuthConfig();
    const redirectUri =
      googleConfig.redirectUri || `${proto}://${host}/api/v1/auth/google/callback`;

    const profile = await exchangeGoogleCodeAndFetchProfile(code, redirectUri);
    const userResult = await authenticateOrRegisterGoogleUser(profile);

    const authConfig = getAuthConfiguration();
    const session = await createSession({
      actor: userResult.actor,
      displayName: userResult.displayName,
      credentialVersion: userResult.credentialVersion,
      authSecret: authConfig.authSecret,
    });

    const destination = new URL(safeReturnTo(stateCheck.returnTo), baseOrigin);
    const response = NextResponse.redirect(destination);
    setAuthCookies(
      response,
      session,
      getAuthCookieConfiguration(authConfig.secureCookies),
    );
    return response;
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Google sign-in could not be completed.';
    return NextResponse.redirect(
      new URL(`/login?error=${encodeURIComponent(msg)}`, baseOrigin),
    );
  }
}
