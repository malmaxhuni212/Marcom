import { NextResponse } from 'next/server';
import { authorizeApiRequest } from '@/auth/access';
import { problemResponse } from '@/auth/http';
import { revokeWorkspaceInvitation } from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ invitationId: string }> },
): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  const { invitationId } = await params;
  const revoked = await revokeWorkspaceInvitation({
    workspaceId: access.actor.workspaceId,
    invitationId,
    actorMembershipId: access.actor.membershipId,
  });

  if (!revoked) {
    return problemResponse({
      type: 'https://marcom.internal/problems/not-found',
      title: 'Invitation not found',
      status: 404,
      detail: 'That invitation does not exist or was already revoked.',
    });
  }

  return NextResponse.json({ revoked: true }, { headers: { 'Cache-Control': 'no-store' } });
}
