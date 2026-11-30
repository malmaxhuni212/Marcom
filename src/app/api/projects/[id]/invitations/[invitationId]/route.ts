import { NextResponse } from 'next/server';
import { authorizeCampaignRequest } from '@/auth/access';
import { revokeCampaignInvitation } from '@/auth/campaign-sharing';
import { problemResponse } from '@/auth/http';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string; invitationId: string }> },
): Promise<NextResponse> {
  const { id, invitationId } = await params;
  const access = await authorizeCampaignRequest(req, id, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  const revoked = await revokeCampaignInvitation({
    campaignId: id,
    invitationId,
    actorUserId: access.actor.userId,
  });

  if (!revoked) {
    return problemResponse({
      type: 'https://marcom.internal/problems/not-found',
      title: 'Invitation not found',
      status: 404,
      detail: 'That invitation does not exist or has already been revoked.',
    });
  }

  return NextResponse.json({ revoked: true }, { headers: { 'Cache-Control': 'no-store' } });
}
