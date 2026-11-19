import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getAuthConfiguration } from '@/auth/config';
import { RegisterUserRequestSchema, type SessionResponse } from '@/auth/contracts';
import { getAuthCookieConfiguration, setAuthCookies } from '@/auth/cookies';
import { problemResponse, validateRequestOrigin } from '@/auth/http';
import {
  EmailAlreadyRegisteredError,
  registerIndividualUser,
  UsernameAlreadyTakenError,
} from '@/auth/register';
import { createSession } from '@/auth/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_REGISTER_BODY_BYTES = 4096;

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const configuration = getAuthConfiguration();
    if (!validateRequestOrigin(request, configuration.appOrigin)) {
      return problemResponse({
        type: 'https://marcom.internal/problems/csrf-rejected',
        title: 'Request rejected',
        status: 403,
        detail: 'The request origin could not be verified.',
      });
    }

    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
      return problemResponse({
        type: 'https://marcom.internal/problems/unsupported-media-type',
        title: 'Unsupported media type',
        status: 415,
        detail: 'The registration request must use application/json.',
      });
    }

    let body: unknown;
    try {
      const rawBody = await request.text();
      if (Buffer.byteLength(rawBody, 'utf8') > MAX_REGISTER_BODY_BYTES) {
        return problemResponse({
          type: 'https://marcom.internal/problems/request-too-large',
          title: 'Request too large',
          status: 413,
          detail: 'The registration request exceeds the allowed size.',
        });
      }
      body = JSON.parse(rawBody);
    } catch {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid request',
        status: 400,
        detail: 'The request body must be valid JSON.',
      });
    }

    const parsed = RegisterUserRequestSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid registration details',
        status: 400,
        detail:
          parsed.error.issues[0]?.message ??
          'Please check your name, email, and password (minimum 8 characters).',
      });
    }

    let registered;
    try {
      registered = await registerIndividualUser(parsed.data);
    } catch (err) {
      if (
        err instanceof EmailAlreadyRegisteredError ||
        err instanceof UsernameAlreadyTakenError
      ) {
        return problemResponse({
          type: 'https://marcom.internal/problems/account-conflict',
          title: 'Account already exists',
          status: 409,
          detail: err.message,
        });
      }
      if (err instanceof Error && (err.message.includes('email') || err.message.includes('Username') || err.message.includes('Password'))) {
        return problemResponse({
          type: 'https://marcom.internal/problems/invalid-request',
          title: 'Invalid registration details',
          status: 400,
          detail: err.message,
        });
      }
      throw err;
    }

    const session = await createSession({
      actor: registered.actor,
      displayName: registered.displayName,
      credentialVersion: registered.credentialVersion,
      authSecret: configuration.authSecret,
    });

    const responseBody: SessionResponse = {
      authenticated: true,
      displayName: session.displayName,
      absoluteExpiresAt: session.absoluteExpiresAt.toISOString(),
      workspaceId: registered.actor.workspaceId,
      ...(registered.actor.workspaceName
        ? { workspaceName: registered.actor.workspaceName }
        : {}),
      ...(registered.actor.workspaceKind
        ? { workspaceKind: registered.actor.workspaceKind }
        : {}),
      ...(registered.actor.role ? { role: registered.actor.role } : {}),
    };

    const response = NextResponse.json(responseBody, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
    setAuthCookies(
      response,
      session,
      getAuthCookieConfiguration(configuration.secureCookies),
    );
    return response;
  } catch (error) {
    const requestId = randomUUID();
    console.error(
      JSON.stringify({
        event: 'auth.register_request_failed',
        requestId,
        errorType: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    return problemResponse(
      {
        type: 'https://marcom.internal/problems/internal-error',
        title: 'Internal server error',
        status: 500,
        detail: 'Account registration could not be completed.',
      },
      { 'X-Request-Id': requestId },
    );
  }
}
