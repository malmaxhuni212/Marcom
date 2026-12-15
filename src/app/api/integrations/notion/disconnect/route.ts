import { NextResponse } from 'next/server';
import { authorizeApiRequest } from '@/auth/access';
import { hasRolePermission } from '@/auth/permissions';
import { isDatabaseConfigured } from '@/db/env';
import { listAccessibleCampaigns } from '@/db/repositories/campaign-repository';
import {
  deleteProjectNotionSyncs,
  disconnectNotion,
  setNotionConnectionCookieOnResponse,
} from '@/marcom/integrations/notion/store';

export async function POST(req: Request) {
  const access = await authorizeApiRequest(req, { allowGuest: true, permission: 'notion:manage' });
  if (!access.ok) return access.response;

  try {
    const body = (await req.json().catch(() => ({}))) as {
      unlinkAllProjects?: boolean;
      projectIds?: string[];
    };

    const shouldUnlinkAll = body.unlinkAllProjects !== false;
    let unlinkedProjectsCount = 0;

    if (!access.isGuest && isDatabaseConfigured() && (shouldUnlinkAll || Array.isArray(body.projectIds))) {
      const accessible = await listAccessibleCampaigns(access.actor).catch(() => []);
      const editableIds = new Set(
        accessible
          .filter((item) => hasRolePermission(item.role, 'notion:manage'))
          .map((item) => item.project.project_id),
      );
      const targetIds = Array.isArray(body.projectIds)
        ? body.projectIds.filter((id) => typeof id === 'string' && editableIds.has(id))
        : [...editableIds];
      unlinkedProjectsCount = await deleteProjectNotionSyncs(targetIds);
    }

    await disconnectNotion(req);
    const response = NextResponse.json({
      success: true,
      disconnected: true,
      unlinkedProjectsCount,
    });
    setNotionConnectionCookieOnResponse(response, null, req);
    return response;
  } catch (err) {
    const msg = (err as Error).message || 'Failed to disconnect Notion.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const access = await authorizeApiRequest(req, { allowGuest: true, permission: 'notion:manage' });
  if (!access.ok) return access.response;

  try {
    await disconnectNotion(req);
    const url = new URL(req.url);
    const returnTo = url.searchParams.get('returnTo') || '/integrations';
    const response = NextResponse.redirect(new URL(`${returnTo}?notion=disconnected`, req.url));
    setNotionConnectionCookieOnResponse(response, null, req);
    return response;
  } catch (err) {
    const msg = (err as Error).message || 'Failed to disconnect Notion.';
    return NextResponse.redirect(
      new URL(`/integrations?notion_error=${encodeURIComponent(msg)}`, req.url),
    );
  }
}
