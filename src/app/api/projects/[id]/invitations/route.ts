import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import {
  CampaignShareError,
  createCampaignInvitation,
} from '@/auth/campaign-sharing';
import { getAuthConfiguration } from '@/auth/config';
import { problemResponse } from '@/auth/http';

const CreateProjectInviteSchema = z.strictObject({
  role: z.enum(['owner', 'editor', 'viewer']).default('editor'),
  email: z.string().trim().max(320).optional().nullable(),
  maxUses: z.number().int().min(1).max(25).optional(),
  expiresInDays: z.number().int().min(1).max(30).optional(),
});

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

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

  const parsed = CreateProjectInviteSchema.safeParse(body);
  if (!parsed.success) {
    return problemResponse({
      type: 'https://marcom.internal/problems/invalid-request',
      title: 'Invalid invitation options',
      status: 400,
      detail: 'Choose a valid role (owner, editor, viewer) and usage limit (1-25).',
    });
  }

  try {
    const authConfig = getAuthConfiguration();
    const requestOrigin = new URL(req.url).origin;
    const result = await createCampaignInvitation({
      campaignId: id,
      invitedByUserId: access.actor.userId,
      role: parsed.data.role,
      email: parsed.data.email ?? null,
      maxUses: parsed.data.maxUses ?? 5,
      expiresInDays: parsed.data.expiresInDays ?? 7,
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
        title: 'Could not create invite link',
        status: error.status,
        detail: error.message,
      });
    }
    return problemResponse({
      type: 'https://marcom.internal/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      detail: 'Could not create invitation link.',
    });
  }
}
