import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { getAuthConfiguration } from '@/auth/config';
import { problemResponse } from '@/auth/http';
import { hasActorPermission } from '@/auth/permissions';
import {
  addOrInviteWorkspaceMemberByEmail,
  listWorkspaceMembersAndInvitations,
  WorkspaceActionError,
} from '@/auth/workspaces';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const AddMemberSchema = z
  .object({
    email: z.string().trim().min(3, 'Please enter a valid email address.').max(320),
    role: z.enum(['owner', 'editor', 'viewer']),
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

export async function GET(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  const canManage = hasActorPermission(access.actor, 'workspace:manage_members');
  const data = await listWorkspaceMembersAndInvitations(
    access.actor.workspaceId,
    access.actor.userId,
    canManage,
  );

  return NextResponse.json(
    {
      workspaceId: access.actor.workspaceId,
      workspaceName: access.actor.workspaceName ?? null,
      workspaceKind: access.actor.workspaceKind ?? 'shared',
      currentRole: access.actor.role ?? 'owner',
      canManageMembers: canManage,
      ...data,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, {
    requireAuthenticatedSession: true,
    permission: 'workspace:manage_members',
  });
  if (!access.ok) return access.response;

  try {
    const body = await req.json().catch(() => null);
    const parsed = AddMemberSchema.safeParse(body);
    if (!parsed.success) {
      return problemResponse({
        type: 'https://marcom.internal/problems/invalid-request',
        title: 'Invalid member details',
        status: 400,
        detail: parsed.error.issues[0]?.message ?? 'Please enter a valid email and role.',
      });
    }

    const authConfig = getAuthConfiguration();
    const origin = resolveRequestOrigin(req, authConfig.appOrigin);
    const result = await addOrInviteWorkspaceMemberByEmail({
      workspaceId: access.actor.workspaceId,
      invitedByMembershipId: access.actor.membershipId,
      email: parsed.data.email,
      role: parsed.data.role,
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
        title: 'Could not add member',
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
      detail: 'Could not add member to workspace.',
    });
  }
}
