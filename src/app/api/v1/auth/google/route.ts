import { NextResponse } from 'next/server';
import {
  buildGoogleAuthUrl,
  createGoogleOAuthState,
  getGoogleOAuthConfig,
} from '@/auth/google';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function safeReturnTo(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export async function GET(req: Request): Promise<NextResponse> {
  const requestUrl = new URL(req.url);
  const host =
    req.headers.get('x-forwarded-host') ||
    req.headers.get('host') ||
    requestUrl.host ||
    '127.0.0.1:3000';
  const proto =
    req.headers.get('x-forwarded-proto') ||
    (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  const callerOrigin = `${proto}://${host}`;
  const returnTo = safeReturnTo(requestUrl.searchParams.get('returnTo'));

  const config = getGoogleOAuthConfig();
  if (!config.isConfigured) {
    return NextResponse.redirect(
      new URL(
        `/login?error=${encodeURIComponent(
          'Google sign-in is not configured yet. Please set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.local, or sign in with email and password.',
        )}`,
        callerOrigin,
      ),
    );
  }

  const redirectUri = config.redirectUri || `${callerOrigin}/api/v1/auth/google/callback`;
  const state = createGoogleOAuthState({
    returnOrigin: callerOrigin,
    returnTo,
  });

  const authUrl = buildGoogleAuthUrl(redirectUri, state, config.clientId);
  return NextResponse.redirect(authUrl);
}
