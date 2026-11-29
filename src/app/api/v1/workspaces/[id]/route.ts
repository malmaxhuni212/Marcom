import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { problemResponse } from '@/auth/http';
import {
  archiveSharedWorkspace,
  renameSharedWorkspace,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RenameWorkspaceSchema = z
  .object({
    name: z.string().trim().min(2, 'Workspace name must be at least 2 characters.').max(120),
  })
  .strict();

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_settings',
  });
  if (!access.ok) return access.response;

  const { id } = await params;
  if (id !== access.actor.workspaceId) {
    return problemResponse({
      type: 'https://marcom.internal/problems/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'Switch to that workspace first to update its settings.',
    });
  }

  try {
    const body = await req.json().catch(() => null);
    const parsed = RenameWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid request',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Invalid workspace name.',
      });
    }

    const updated = await renameSharedWorkspace({
      workspaceId: id,
      actorMembershipId: access.actor.membershipId,
      name: parsed.data.name,
    });
    return NextResponse.json(updated, { headers: { 'Cache-Control': 'no-store' } });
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
      detail: 'Could not rename workspace.',
    });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_settings',
  });
  if (!access.ok) return access.response;

  const { id } = await params;
  if (id !== access.actor.workspaceId) {
    return problemResponse({
      type: 'https://marcom.internal/problems/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'Switch to that workspace first to archive it.',
    });
  }

  try {
    const result = await archiveSharedWorkspace({
      workspaceId: id,
      actorUserId: access.actor.userId,
      actorMembershipId: access.actor.membershipId,
      currentSessionId: access.session?.id ?? null,
    });
    return NextResponse.json(
      { archived: true, fallbackWorkspaceId: result.fallbackWorkspaceId },
      { headers: { 'Cache-Control': 'no-store' } },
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
      detail: 'Could not archive workspace.',
    });
  }
}
