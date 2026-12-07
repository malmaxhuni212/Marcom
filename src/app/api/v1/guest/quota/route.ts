import { NextResponse } from 'next/server';
import { authorizeApiRequest } from '@/auth/access';
import { resolveGuestIdentity, setGuestCookie } from '@/auth/guest';
import { getGuestQuotaSnapshot } from '@/db/repositories/guest-quota-repository';
import { resolveUserAiEntitlement } from '@/marcom/ai/tier';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(req, { allowGuest: true });
  if (!access.ok) return access.response;

  const guest = access.guest ?? resolveGuestIdentity(req);
  const quota = await getGuestQuotaSnapshot(guest.guestIdHash);
  const isTeamAuthenticated = !access.isGuest && Boolean(access.session);
  const entitlement = await resolveUserAiEntitlement({
    isGuest: !isTeamAuthenticated,
    actor: isTeamAuthenticated ? (access.authenticatedActor ?? access.actor) : null,
  });

  const response = NextResponse.json(
    {
      authenticated: isTeamAuthenticated,
      mode: isTeamAuthenticated ? 'team' : 'guest',
      displayName: access.session?.displayName ?? 'Guest',
      workspaceId: access.session?.actor.workspaceId ?? null,
      workspaceName: access.session?.actor.workspaceName ?? null,
      workspaceKind: access.session?.actor.workspaceKind ?? null,
      role: access.session?.actor.role ?? null,
      isAdmin: entitlement.isAdmin,
      canUsePaidModels: entitlement.canUsePaidModels,
      guestToken: guest.token,
      quota,
    },
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );

  setGuestCookie(response, guest.token);
  return response;
}
