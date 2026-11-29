import { NextResponse } from 'next/server';
import { authorizeApiRequest } from '@/auth/access';
import { getAuthConfiguration } from '@/auth/config';
import { problemResponse } from '@/auth/http';
import {
  acceptWorkspaceInvitation,
  previewWorkspaceInvitation,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { allowGuest: true });
  if (!access.ok) return access.response;

  const { token } = await params;
  const authConfig = getAuthConfiguration();
  const preview = await previewWorkspaceInvitation({
    token,
    authSecret: authConfig.authSecret,
  });

  return NextResponse.json(
    {
      ...preview,
      isAuthenticated: !access.isGuest && Boolean(access.session),
      currentUserDisplayName: access.session?.displayName ?? null,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  if (!access.session) {
    return problemResponse({
      type: 'https://marcom.internal/problems/authentication-required',
      title: 'Authentication required',
      status: 401,
      detail: 'Please sign in or create an account to accept this invitation.',
    });
  }

  const { token } = await params;
  try {
    const authConfig = getAuthConfiguration();
    const joined = await acceptWorkspaceInvitation({
      token,
      userId: access.actor.userId,
      currentSessionId: access.session.id,
      authSecret: authConfig.authSecret,
    });
    return NextResponse.json(
      {
        joined: true,
        workspaceId: joined.actor.workspaceId,
        workspaceName: joined.workspaceName,
        role: joined.role,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Could not accept invitation',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not accept workspace invitation.',
    });
  }
}
