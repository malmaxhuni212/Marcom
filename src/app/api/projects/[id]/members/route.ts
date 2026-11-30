import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import {
  addOrInviteCampaignMemberByEmail,
  CampaignShareError,
  listCampaignMembersAndInvitations,
} from '@/auth/campaign-sharing';
import { getAuthConfiguration } from '@/auth/config';
import { problemResponse } from '@/auth/http';
import { hasRolePermission } from '@/auth/permissions';

const AddProjectMemberSchema = z.strictObject({
  email: z.string().trim().min(3).max(320),
  role: z.enum(['owner', 'editor', 'viewer']).default('editor'),
});

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const access = await authorizeCampaignRequest(req, id, {
    requireAuthenticatedSession: true,
    permission: 'workspace:read',
  });
  if (!access.ok) return access.response;

  try {
    const role = access.campaignAccess?.role ?? access.actor.role ?? 'owner';
    const canManage = hasRolePermission(role, 'workspace:manage_members');
    const data = await listCampaignMembersAndInvitations(
      id,
      access.actor.userId,
      canManage,
    );
    return NextResponse.json(
      {
        ...data,
        currentUserRole: role,
        canManage,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof CampaignShareError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/project-share-error',
        title: 'Could not load project access',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not load project members.',
    });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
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

  const parsed = AddProjectMemberSchema.safeParse(body);
  if (!parsed.success) {
    return problemResponse({
      type: 'https://marcom.internal/problems/invalid-request',
      title: 'Invalid request',
      status: 400,
      detail: 'Provide a valid email address and role (owner, editor, or viewer).',
    });
  }

  try {
    const authConfig = getAuthConfiguration();
    const requestOrigin = new URL(req.url).origin;
    const result = await addOrInviteCampaignMemberByEmail({
      campaignId: id,
      invitedByUserId: access.actor.userId,
      email: parsed.data.email,
      role: parsed.data.role,
      authSecret: authConfig.authSecret,
      appOrigin: requestOrigin || authConfig.appOrigin,
    });
    return NextResponse.json(result, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof CampaignShareError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/project-share-error',
        title: 'Could not invite member',
        status: error.status,
        detail: error.message,
      });
    }
    if (error instanceof Error && error.message.toLowerCase().includes('email')) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid email',
        status: 400,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not add or invite member to this project.',
    });
  }
}
