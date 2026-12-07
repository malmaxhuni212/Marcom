import { desc, ne } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { authorizeApiRequest } from '@/auth/access';
import { getDatabase } from '@/db/client';
import { isDatabaseConfigured } from '@/db/env';
import { users } from '@/db/schema';
import {
  isSharedPilotEmail,
  resolvePilotAdminEmail,
  resolveUserAiEntitlement,
} from '@/marcom/ai/tier';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export interface AdminUserSummary {
  id: string;
  email: string;
  displayName: string;
  username: string | null;
  authMethod: string;
  status: string;
  isAdmin: boolean;
  canUsePaidModels: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/**
 * GET /api/v1/admin/users
 * Admin-only endpoint listing all registered MARCOM users and their paid model access status.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const access = await authorizeApiRequest(request, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  const entitlement = await resolveUserAiEntitlement({
    isGuest: access.isGuest,
    actor: access.authenticatedActor ?? access.actor,
  });

  if (!entitlement.isAdmin) {
    return NextResponse.json(
      { error: 'Admin access required to manage model permissions.' },
      { status: 403 },
    );
  }

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Database is not configured for user management.' },
      { status: 503 },
    );
  }

  const db = getDatabase();
  const pilotAdminEmail = resolvePilotAdminEmail();
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      emailNormalized: users.emailNormalized,
      displayName: users.displayName,
      usernameNormalized: users.usernameNormalized,
      authMethod: users.authMethod,
      status: users.status,
      isAdmin: users.isAdmin,
      canUsePaidModels: users.canUsePaidModels,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(ne(users.authMethod, 'local_actor'))
    .orderBy(desc(users.isAdmin), desc(users.createdAt));

  const items: AdminUserSummary[] = rows.map((row) => {
    const emailLower = row.emailNormalized.toLowerCase();
    const effectiveAdmin =
      Boolean(row.isAdmin) ||
      isSharedPilotEmail(emailLower) ||
      (pilotAdminEmail !== null && emailLower === pilotAdminEmail);
    return {
      id: row.id,
      email: row.email,
      displayName: row.displayName,
      username: row.usernameNormalized ?? null,
      authMethod: row.authMethod,
      status: row.status,
      isAdmin: effectiveAdmin,
      canUsePaidModels: effectiveAdmin || Boolean(row.canUsePaidModels),
      lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  });

  return NextResponse.json(
    { users: items },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
