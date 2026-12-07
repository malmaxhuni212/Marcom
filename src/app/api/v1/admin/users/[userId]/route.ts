import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { getDatabase } from '@/db/client';
import { isDatabaseConfigured } from '@/db/env';
import { auditEvents, users } from '@/db/schema';
import {
  isSharedPilotEmail,
  resolvePilotAdminEmail,
  resolveUserAiEntitlement,
} from '@/marcom/ai/tier';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PatchUserPaidAccessSchema = z
  .object({
    canUsePaidModels: z.boolean(),
  })
  .strict();

type RouteCtx = { params: Promise<{ userId: string }> };

/**
 * PATCH /api/v1/admin/users/[userId]
 * Admin-only endpoint to grant or revoke paid AI model access (`can_use_paid_models`) for a user.
 */
export async function PATCH(request: Request, { params }: RouteCtx): Promise<NextResponse> {
  const access = await authorizeApiRequest(request, { requireAuthenticatedSession: true });
  if (!access.ok) return access.response;

  const actor = access.authenticatedActor ?? access.actor;
  const entitlement = await resolveUserAiEntitlement({
    isGuest: access.isGuest,
    actor,
  });

  if (!entitlement.isAdmin) {
    return NextResponse.json(
      { error: 'Admin access required to update model permissions.' },
      { status: 403 },
    );
  }

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Database is not configured for user management.' },
      { status: 503 },
    );
  }

  const { userId } = await params;
  if (!UUID_REGEX.test(userId)) {
    return NextResponse.json({ error: 'Invalid user ID.' }, { status: 400 });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = PatchUserPaidAccessSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Expected { "canUsePaidModels": boolean }.' },
      { status: 400 },
    );
  }

  const db = getDatabase();
  const pilotAdminEmail = resolvePilotAdminEmail();

  const [target] = await db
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
    .where(eq(users.id, userId))
    .limit(1);

  if (!target) {
    return NextResponse.json({ error: 'User not found.' }, { status: 404 });
  }

  const targetEmailLower = target.emailNormalized.toLowerCase();
  const targetIsAdmin =
    Boolean(target.isAdmin) ||
    isSharedPilotEmail(targetEmailLower) ||
    (pilotAdminEmail !== null && targetEmailLower === pilotAdminEmail);

  if (targetIsAdmin && !parsed.data.canUsePaidModels) {
    return NextResponse.json(
      { error: 'System admin account always retains paid model access.' },
      { status: 400 },
    );
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        canUsePaidModels: parsed.data.canUsePaidModels,
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: actor.workspaceId,
      actorType: 'membership',
      actorMembershipId: actor.membershipId,
      action: parsed.data.canUsePaidModels
        ? 'admin.paid_models_granted'
        : 'admin.paid_models_revoked',
      subjectType: 'user',
      subjectId: userId,
      safeDiff: {
        previousCanUsePaidModels: Boolean(target.canUsePaidModels),
        nextCanUsePaidModels: parsed.data.canUsePaidModels,
      },
    });
  });

  return NextResponse.json(
    {
      user: {
        id: target.id,
        email: target.email,
        displayName: target.displayName,
        username: target.usernameNormalized ?? null,
        authMethod: target.authMethod,
        status: target.status,
        isAdmin: targetIsAdmin,
        canUsePaidModels: targetIsAdmin || parsed.data.canUsePaidModels,
        lastLoginAt: target.lastLoginAt ? target.lastLoginAt.toISOString() : null,
        createdAt: target.createdAt.toISOString(),
      },
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
