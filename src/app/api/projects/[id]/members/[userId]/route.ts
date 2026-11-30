import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import {
  CampaignShareError,
  removeCampaignMember,
  updateCampaignMemberRole,
} from '@/auth/campaign-sharing';
import { problemResponse } from '@/auth/http';
import { hasRolePermission } from '@/auth/permissions';

const UpdateProjectMemberRoleSchema = z.strictObject({
  role: z.enum(['owner', 'editor', 'viewer']),
});

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string; userId: string }> },
): Promise<NextResponse> {
  const { id, userId } = await params;
  const access = await authorizeCampaignRequest(req, id, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return problemResponse({
      type: 'https://marcom.internal/problems/invalid-request',
      title: 'Invalid request',
      status: 400,
      detail: 'Request body must be valid JSON.',
    });
  }

  const parsed = UpdateProjectMemberRoleSchema.safeParse(body);
  if (!parsed.success) {
    return problemResponse({
      type: 'https://marcom.internal/problems/invalid-request',
      title: 'Invalid role',
      status: 400,
      detail: 'Role must be one of owner, editor, or viewer.',
    });
  }

  try {
    const result = await updateCampaignMemberRole({
      campaignId: id,
      targetUserId: userId,
      nextRole: parsed.data.role,
      actorUserId: access.actor.userId,
    });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof CampaignShareError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/project-share-error',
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
  { params }: { params: Promise<{ id: string; userId: string }> },
): Promise<NextResponse> {
  const { id, userId } = await params;
  const access = await authorizeCampaignRequest(req, id, {
    requireAuthenticatedSession: true,
    permission: 'workspace:read',
  });
  if (!access.ok) return access.response;

  const isSelf = userId === access.actor.userId;
  const role = access.campaignAccess?.role ?? access.actor.role ?? 'owner';
  if (!isSelf && !hasRolePermission(role, 'workspace:manage_members')) {
    return problemResponse({
      type: 'https://marcom.internal/problems/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'Only a project owner can remove other members.',
    });
  }

  try {
    const result = await removeCampaignMember({
      campaignId: id,
      targetUserId: userId,
      actorUserId: access.actor.userId,
    });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof CampaignShareError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/project-share-error',
        title: 'Could not remove member',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not remove project member.',
    });
  }
}
