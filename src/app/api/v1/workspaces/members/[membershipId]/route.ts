import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { problemResponse } from '@/auth/http';
import { normalizeWorkspaceRole } from '@/auth/permissions';
import {
  removeWorkspaceMember,
  updateWorkspaceMemberRole,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UpdateRoleSchema = z
  .object({
    role: z.enum(['owner', 'editor', 'viewer']),
  })
  .strict();

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ membershipId: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  const { membershipId } = await params;
  try {
    const body = await req.json().catch(() => null);
    const parsed = UpdateRoleSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid role',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Role must be owner, editor, or viewer.',
      });
    }

    const updated = await updateWorkspaceMemberRole({
      workspaceId: access.actor.workspaceId,
      targetMembershipId: membershipId,
      nextRole: parsed.data.role,
      actorMembershipId: access.actor.membershipId,
    });
    return NextResponse.json(updated, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Could not update role',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not update member role.',
    });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ membershipId: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  const { membershipId } = await params;
  try {
    const result = await removeWorkspaceMember({
      workspaceId: access.actor.workspaceId,
      targetMembershipId: membershipId,
      actorMembershipId: access.actor.membershipId,
      actorRole: normalizeWorkspaceRole(access.actor.role),
    });
    return NextResponse.json(
      { removed: true, ...result },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Could not remove member',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not remove workspace member.',
    });
  }
}
