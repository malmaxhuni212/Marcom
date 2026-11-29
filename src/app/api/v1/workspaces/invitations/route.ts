import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { getAuthConfiguration } from '@/auth/config';
import { problemResponse } from '@/auth/http';
import { createWorkspaceInvitation, WorkspaceActionError } from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CreateInvitationSchema = z
  .object({
    role: z.enum(['owner', 'editor', 'viewer']),
    email: z.string().trim().max(320).optional().nullable(),
    maxUses: z.number().int().min(1).max(25).optional(),
    expiresInDays: z.number().int().min(1).max(30).optional(),
  })
  .strict();

function resolveRequestOrigin(req: Request, fallbackOrigin: string): string {
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  if (!host) return fallbackOrigin;
  const proto =
    req.headers.get('x-forwarded-proto') ||
    (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${proto}://${host}`;
}

export async function POST(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  try {
    const body = await req.json().catch(() => null);
    const parsed = CreateInvitationSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid invitation parameters',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Invalid invitation details.',
      });
    }

    const authConfig = getAuthConfiguration();
    const origin = resolveRequestOrigin(req, authConfig.appOrigin);
    const result = await createWorkspaceInvitation({
      workspaceId: access.actor.workspaceId,
      invitedByMembershipId: access.actor.membershipId,
      role: parsed.data.role,
      email: parsed.data.email || null,
      maxUses: parsed.data.maxUses,
      expiresInDays: parsed.data.expiresInDays,
      authSecret: authConfig.authSecret,
      appOrigin: origin,
    });

    return NextResponse.json(result, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof WorkspaceActionError) {
      return problemResponse({
        type: 'https://marcom.internal/problems/workspace-error',
        title: 'Could not create invitation',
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
      detail: 'Could not generate invite link.',
    });
  }
}
