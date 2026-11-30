import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { problemResponse } from '@/auth/http';
import {
  createSharedWorkspace,
  listUserWorkspaces,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CreateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(2, 'Workspace name must be at least 2 characters.').max(120),
  })
  .strict();

export async function GET(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  const workspaces = await listUserWorkspaces(access.actor.userId, access.actor.workspaceId);
  return NextResponse.json(
    {
      activeWorkspaceId: access.actor.workspaceId,
      workspaces,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  try {
    const body = await req.json().catch(() => null);
    const parsed = CreateWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid workspace name',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Please enter a valid workspace name.',
      });
    }

    const created = await createSharedWorkspace({
      userId: access.actor.userId,
      name: parsed.data.name,
      currentSessionId: access.session?.id ?? null,
    });

    const workspaces = await listUserWorkspaces(access.actor.userId, created.actor.workspaceId);
    return NextResponse.json(
      {
        workspace: created.workspace,
        activeWorkspaceId: created.actor.workspaceId,
        workspaces,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Workspace error',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not create workspace.',
    });
  }
}
