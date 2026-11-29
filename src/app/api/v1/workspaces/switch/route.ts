import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { problemResponse } from '@/auth/http';
import {
  listUserWorkspaces,
  switchSessionWorkspace,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SwitchWorkspaceSchema = z
  .object({
    workspaceId: z.string().uuid('Invalid workspace ID.'),
  })
  .strict();

export async function POST(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  if (!access.session) {
    return problemResponse({
      type: 'https://marcom.internal/problems/authentication-required',
      title: 'Authentication required',
      status: 401,
      detail: 'An active authenticated session is required to switch workspaces.',
    });
  }

  try {
    const body = await req.json().catch(() => null);
    const parsed = SwitchWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid request',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Invalid workspace selection.',
      });
    }

    const nextActor = await switchSessionWorkspace({
      sessionId: access.session.id,
      userId: access.actor.userId,
      targetWorkspaceId: parsed.data.workspaceId,
    });

    const workspaces = await listUserWorkspaces(access.actor.userId, nextActor.workspaceId);
    return NextResponse.json(
      {
        activeWorkspaceId: nextActor.workspaceId,
        workspaceName: nextActor.workspaceName ?? null,
        workspaceKind: nextActor.workspaceKind ?? 'shared',
        role: nextActor.role ?? 'owner',
        workspaces,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Cannot switch workspace',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not switch workspace.',
    });
  }
}
