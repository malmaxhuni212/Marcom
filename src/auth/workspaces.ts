import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { and, asc, count, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import type { ActorContext, WorkspaceKind, WorkspaceRole } from '@/db/local-actor';
import {
  auditEvents,
  authSessions,
  users,
  workspaceInvitations,
  workspaceMemberships,
  workspaces,
} from '@/db/schema';
import { normalizeEmail, validateEmail } from './password';
import { normalizeWorkspaceRole } from './permissions';

const INVITE_TOKEN_BYTES = 24;
const DEFAULT_INVITE_TTL_DAYS = 7;
const MAX_INVITE_TTL_DAYS = 30;

export class WorkspaceActionError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'WorkspaceActionError';
    this.status = status;
  }
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  kind: WorkspaceKind;
  role: WorkspaceRole;
  isActive: boolean;
  memberCount: number;
}

export interface WorkspaceMemberItem {
  membershipId: string;
  userId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: string | null;
  isCurrentUser: boolean;
}

export interface WorkspaceInvitationItem {
  id: string;
  email: string | null;
  role: WorkspaceRole;
  maxUses: number;
  useCount: number;
  expiresAt: string;
  createdAt: string;
  invitedByName: string;
}

export interface InvitationPreview {
  valid: boolean;
  reason?: string;
  workspaceName?: string;
  role?: WorkspaceRole;
  invitedByName?: string;
  restrictedEmail?: string | null;
  expiresAt?: string;
}

export function hashInvitationToken(authSecret: string, rawToken: string): string {
  if (Buffer.byteLength(authSecret, 'utf8') < 32) {
    throw new Error('AUTH_SECRET must contain at least 32 bytes.');
  }
  return createHmac('sha256', authSecret)
    .update(`workspace-invite\0${rawToken}`)
    .digest('hex');
}

export function generateRawInvitationToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
}

function buildSharedWorkspaceSlug(name: string): string {
  const base = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = randomBytes(3).toString('hex');
  return `team-${base || 'space'}-${suffix}`.slice(0, 80);
}

export function maskEmailHint(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return email;
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export async function listUserWorkspaces(
  userId: string,
  activeWorkspaceId: string,
  database: MarcomDatabase = getDatabase(),
): Promise<WorkspaceSummary[]> {
  const rows = await database
    .select({
      id: workspaces.id,
      name: workspaces.name,
      slug: workspaces.slug,
      kind: workspaces.kind,
      role: workspaceMemberships.role,
    })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
    .where(
      and(
        eq(workspaceMemberships.userId, userId),
        eq(workspaceMemberships.status, 'active'),
        eq(workspaces.status, 'active'),
      ),
    )
    .orderBy(asc(workspaces.kind), asc(workspaces.name));

  if (rows.length === 0) return [];

  const workspaceIds = rows.map((r) => r.id);
  const memberCounts = await database
    .select({
      workspaceId: workspaceMemberships.workspaceId,
      total: count(),
    })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.status, 'active'),
        sql`${workspaceMemberships.workspaceId} IN (${sql.join(
          workspaceIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      ),
    )
    .groupBy(workspaceMemberships.workspaceId);

  const countMap = new Map<string, number>();
  for (const row of memberCounts) {
    countMap.set(row.workspaceId, Number(row.total));
  }

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: (row.kind === 'personal' ? 'personal' : 'shared') as WorkspaceKind,
    role: normalizeWorkspaceRole(row.role),
    isActive: row.id === activeWorkspaceId,
    memberCount: countMap.get(row.id) ?? 1,
  }));
}

export async function createSharedWorkspace(
  input: {
    userId: string;
    name: string;
    currentSessionId?: string | null;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{
  workspace: WorkspaceSummary;
  actor: ActorContext;
}> {
  const name = input.name.trim();
  if (name.length < 2 || name.length > 120) {
    throw new WorkspaceActionError('Workspace name must be between 2 and 120 characters.', 400);
  }

  const now = input.now ?? new Date();
  const workspaceId = randomUUID();
  const membershipId = randomUUID();
  const slug = buildSharedWorkspaceSlug(name);

  return database.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id: workspaceId,
      name,
      slug,
      kind: 'shared',
      status: 'active',
      defaultTimezone: 'Europe/London',
      createdAt: now,
      updatedAt: now,
    });

    await tx.insert(workspaceMemberships).values({
      id: membershipId,
      workspaceId,
      userId: input.userId,
      role: 'owner',
      status: 'active',
      joinedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (input.currentSessionId) {
      await tx
        .update(authSessions)
        .set({ workspaceId, membershipId, lastSeenAt: now })
        .where(
          and(
            eq(authSessions.id, input.currentSessionId),
            eq(authSessions.userId, input.userId),
            isNull(authSessions.revokedAt),
          ),
        );
    }

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId,
      actorType: 'membership',
      actorMembershipId: membershipId,
      action: 'workspace.created',
      subjectType: 'workspace',
      subjectId: workspaceId,
      safeDiff: { name, kind: 'shared', role: 'owner' },
      createdAt: now,
    });

    return {
      workspace: {
        id: workspaceId,
        name,
        slug,
        kind: 'shared',
        role: 'owner',
        isActive: Boolean(input.currentSessionId),
        memberCount: 1,
      },
      actor: {
        workspaceId,
        userId: input.userId,
        membershipId,
        role: 'owner',
        workspaceKind: 'shared',
        workspaceName: name,
      },
    };
  });
}

export async function switchSessionWorkspace(
  input: {
    sessionId: string;
    userId: string;
    targetWorkspaceId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<ActorContext> {
  const now = input.now ?? new Date();

  return database.transaction(async (tx) => {
    const [target] = await tx
      .select({
        workspaceId: workspaces.id,
        workspaceName: workspaces.name,
        workspaceKind: workspaces.kind,
        membershipId: workspaceMemberships.id,
        role: workspaceMemberships.role,
      })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
      .where(
        and(
          eq(workspaceMemberships.workspaceId, input.targetWorkspaceId),
          eq(workspaceMemberships.userId, input.userId),
          eq(workspaceMemberships.status, 'active'),
          eq(workspaces.status, 'active'),
        ),
      )
      .limit(1);

    if (!target) {
      throw new WorkspaceActionError(
        'You do not have active access to that workspace.',
        403,
      );
    }

    const updated = await tx
      .update(authSessions)
      .set({
        workspaceId: target.workspaceId,
        membershipId: target.membershipId,
        lastSeenAt: now,
      })
      .where(
        and(
          eq(authSessions.id, input.sessionId),
          eq(authSessions.userId, input.userId),
          isNull(authSessions.revokedAt),
        ),
      )
      .returning({ id: authSessions.id });

    if (updated.length === 0) {
      throw new WorkspaceActionError('Your session is no longer active.', 401);
    }

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: target.workspaceId,
      actorType: 'membership',
      actorMembershipId: target.membershipId,
      action: 'auth.workspace_switched',
      subjectType: 'auth_session',
      subjectId: input.sessionId,
      safeDiff: { workspaceId: target.workspaceId, workspaceKind: target.workspaceKind },
      createdAt: now,
    });

    return {
      workspaceId: target.workspaceId,
      userId: input.userId,
      membershipId: target.membershipId,
      role: normalizeWorkspaceRole(target.role),
      workspaceKind: (target.workspaceKind === 'personal' ? 'personal' : 'shared') as WorkspaceKind,
      workspaceName: target.workspaceName,
    };
  });
}

export async function renameSharedWorkspace(
  input: {
    workspaceId: string;
    actorMembershipId: string;
    name: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ id: string; name: string }> {
  const name = input.name.trim();
  if (name.length < 2 || name.length > 120) {
    throw new WorkspaceActionError('Workspace name must be between 2 and 120 characters.', 400);
  }
  const now = input.now ?? new Date();

  return database.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: workspaces.id, kind: workspaces.kind, name: workspaces.name })
      .from(workspaces)
      .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.status, 'active')))
      .limit(1);

    if (!existing) {
      throw new WorkspaceActionError('Workspace not found.', 404);
    }
    if (existing.kind !== 'shared') {
      throw new WorkspaceActionError('Personal workspaces cannot be renamed here.', 400);
    }

    await tx
      .update(workspaces)
      .set({ name, updatedAt: now })
      .where(eq(workspaces.id, input.workspaceId));

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.actorMembershipId,
      action: 'workspace.renamed',
      subjectType: 'workspace',
      subjectId: input.workspaceId,
      safeDiff: { previousName: existing.name, nextName: name },
      createdAt: now,
    });

    return { id: input.workspaceId, name };
  });
}

export async function archiveSharedWorkspace(
  input: {
    workspaceId: string;
    actorUserId: string;
    actorMembershipId: string;
    currentSessionId?: string | null;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ fallbackWorkspaceId: string | null }> {
  const now = input.now ?? new Date();

  return database.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: workspaces.id, kind: workspaces.kind, name: workspaces.name })
      .from(workspaces)
      .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.status, 'active')))
      .limit(1);

    if (!existing) {
      throw new WorkspaceActionError('Workspace not found.', 404);
    }
    if (existing.kind !== 'shared') {
      throw new WorkspaceActionError('Personal workspaces cannot be archived.', 400);
    }

    const [fallbackMembership] = await tx
      .select({
        workspaceId: workspaceMemberships.workspaceId,
        membershipId: workspaceMemberships.id,
      })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
      .where(
        and(
          eq(workspaceMemberships.userId, input.actorUserId),
          ne(workspaceMemberships.workspaceId, input.workspaceId),
          eq(workspaceMemberships.status, 'active'),
          eq(workspaces.status, 'active'),
        ),
      )
      .orderBy(asc(workspaces.kind))
      .limit(1);

    if (input.currentSessionId && fallbackMembership) {
      await tx
        .update(authSessions)
        .set({
          workspaceId: fallbackMembership.workspaceId,
          membershipId: fallbackMembership.membershipId,
          lastSeenAt: now,
        })
        .where(
          and(
            eq(authSessions.id, input.currentSessionId),
            eq(authSessions.userId, input.actorUserId),
            isNull(authSessions.revokedAt),
          ),
        );
    }

    await tx
      .update(authSessions)
      .set({ revokedAt: now, revocationReason: 'Workspace archived' })
      .where(and(eq(authSessions.workspaceId, input.workspaceId), isNull(authSessions.revokedAt)));

    await tx
      .update(workspaceInvitations)
      .set({ revokedAt: now })
      .where(
        and(eq(workspaceInvitations.workspaceId, input.workspaceId), isNull(workspaceInvitations.revokedAt)),
      );

    await tx
      .update(workspaces)
      .set({ status: 'archived', updatedAt: now })
      .where(eq(workspaces.id, input.workspaceId));

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.actorMembershipId,
      action: 'workspace.archived',
      subjectType: 'workspace',
      subjectId: input.workspaceId,
      safeDiff: { name: existing.name },
      createdAt: now,
    });

    return { fallbackWorkspaceId: fallbackMembership?.workspaceId ?? null };
  });
}

export async function listWorkspaceMembersAndInvitations(
  workspaceId: string,
  currentUserId: string,
  includeInvitations: boolean,
  database: MarcomDatabase = getDatabase(),
  now: Date = new Date(),
): Promise<{
  members: WorkspaceMemberItem[];
  invitations: WorkspaceInvitationItem[];
}> {
  const memberRows = await database
    .select({
      membershipId: workspaceMemberships.id,
      userId: users.id,
      displayName: users.displayName,
      email: users.email,
      role: workspaceMemberships.role,
      joinedAt: workspaceMemberships.joinedAt,
    })
    .from(workspaceMemberships)
    .innerJoin(users, eq(users.id, workspaceMemberships.userId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.status, 'active'),
        eq(users.status, 'active'),
      ),
    )
    .orderBy(asc(workspaceMemberships.createdAt));

  const members: WorkspaceMemberItem[] = memberRows.map((row) => ({
    membershipId: row.membershipId,
    userId: row.userId,
    displayName: row.displayName,
    email: row.email,
    role: normalizeWorkspaceRole(row.role),
    joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
    isCurrentUser: row.userId === currentUserId,
  }));

  if (!includeInvitations) {
    return { members, invitations: [] };
  }

  const inviteRows = await database
    .select({
      id: workspaceInvitations.id,
      emailNormalized: workspaceInvitations.emailNormalized,
      role: workspaceInvitations.role,
      maxUses: workspaceInvitations.maxUses,
      useCount: workspaceInvitations.useCount,
      expiresAt: workspaceInvitations.expiresAt,
      createdAt: workspaceInvitations.createdAt,
      invitedByName: users.displayName,
    })
    .from(workspaceInvitations)
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaceInvitations.workspaceId),
        eq(workspaceMemberships.id, workspaceInvitations.invitedByMembershipId),
      ),
    )
    .innerJoin(users, eq(users.id, workspaceMemberships.userId))
    .where(
      and(
        eq(workspaceInvitations.workspaceId, workspaceId),
        isNull(workspaceInvitations.revokedAt),
        gt(workspaceInvitations.expiresAt, now),
        lt(workspaceInvitations.useCount, workspaceInvitations.maxUses),
      ),
    )
    .orderBy(asc(workspaceInvitations.createdAt));

  const invitations: WorkspaceInvitationItem[] = inviteRows.map((row) => ({
    id: row.id,
    email: row.emailNormalized,
    role: normalizeWorkspaceRole(row.role),
    maxUses: row.maxUses,
    useCount: row.useCount,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    invitedByName: row.invitedByName,
  }));

  return { members, invitations };
}

export async function createWorkspaceInvitation(
  input: {
    workspaceId: string;
    invitedByMembershipId: string;
    role: WorkspaceRole;
    email?: string | null;
    maxUses?: number;
    expiresInDays?: number;
    authSecret: string;
    appOrigin: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{
  inviteUrl: string;
  invitation: WorkspaceInvitationItem;
}> {
  const now = input.now ?? new Date();
  const emailNormalized = input.email?.trim() ? validateEmail(input.email) : null;
  const maxUses = Math.min(25, Math.max(1, Math.floor(input.maxUses ?? 1)));
  const expiresInDays = Math.min(
    MAX_INVITE_TTL_DAYS,
    Math.max(1, Math.floor(input.expiresInDays ?? DEFAULT_INVITE_TTL_DAYS)),
  );
  const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);
  const rawToken = generateRawInvitationToken();
  const tokenHash = hashInvitationToken(input.authSecret, rawToken);
  const invitationId = randomUUID();

  return database.transaction(async (tx) => {
    const [ws] = await tx
      .select({ id: workspaces.id, kind: workspaces.kind })
      .from(workspaces)
      .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.status, 'active')))
      .limit(1);

    if (!ws) throw new WorkspaceActionError('Workspace not found.', 404);
    if (ws.kind !== 'shared') {
      throw new WorkspaceActionError('Invitations can only be created for Shared Workspaces.', 400);
    }

    const [inviter] = await tx
      .select({ displayName: users.displayName })
      .from(workspaceMemberships)
      .innerJoin(users, eq(users.id, workspaceMemberships.userId))
      .where(eq(workspaceMemberships.id, input.invitedByMembershipId))
      .limit(1);

    await tx.insert(workspaceInvitations).values({
      id: invitationId,
      workspaceId: input.workspaceId,
      invitedByMembershipId: input.invitedByMembershipId,
      emailNormalized,
      role: input.role,
      tokenHash,
      maxUses,
      useCount: 0,
      expiresAt,
      createdAt: now,
    });

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.invitedByMembershipId,
      action: 'workspace.invitation_created',
      subjectType: 'workspace_invitation',
      subjectId: invitationId,
      safeDiff: { role: input.role, maxUses, hasEmailRestriction: Boolean(emailNormalized) },
      createdAt: now,
    });

    const baseOrigin = input.appOrigin.replace(/\/+$/, '');
    return {
      inviteUrl: `${baseOrigin}/invite/${rawToken}`,
      invitation: {
        id: invitationId,
        email: emailNormalized,
        role: input.role,
        maxUses,
        useCount: 0,
        expiresAt: expiresAt.toISOString(),
        createdAt: now.toISOString(),
        invitedByName: inviter?.displayName ?? 'Workspace Owner',
      },
    };
  });
}

export async function addOrInviteWorkspaceMemberByEmail(
  input: {
    workspaceId: string;
    invitedByMembershipId: string;
    email: string;
    role: WorkspaceRole;
    authSecret: string;
    appOrigin: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<
  | { addedDirectly: true; member: WorkspaceMemberItem }
  | { addedDirectly: false; inviteUrl: string; invitation: WorkspaceInvitationItem }
> {
  const now = input.now ?? new Date();
  const emailNormalized = validateEmail(input.email);

  const [ws] = await database
    .select({ id: workspaces.id, kind: workspaces.kind })
    .from(workspaces)
    .where(and(eq(workspaces.id, input.workspaceId), eq(workspaces.status, 'active')))
    .limit(1);

  if (!ws) throw new WorkspaceActionError('Workspace not found.', 404);
  if (ws.kind !== 'shared') {
    throw new WorkspaceActionError('Members can only be added to Shared Workspaces.', 400);
  }

  const [existingUser] = await database
    .select({
      id: users.id,
      displayName: users.displayName,
      email: users.email,
      status: users.status,
    })
    .from(users)
    .where(eq(users.emailNormalized, emailNormalized))
    .limit(1);

  if (!existingUser || existingUser.status !== 'active') {
    const invite = await createWorkspaceInvitation(
      {
        workspaceId: input.workspaceId,
        invitedByMembershipId: input.invitedByMembershipId,
        role: input.role,
        email: emailNormalized,
        maxUses: 1,
        authSecret: input.authSecret,
        appOrigin: input.appOrigin,
        now,
      },
      database,
    );
    return { addedDirectly: false, ...invite };
  }

  return database.transaction(async (tx) => {
    const [existingMembership] = await tx
      .select({
        id: workspaceMemberships.id,
        status: workspaceMemberships.status,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, input.workspaceId),
          eq(workspaceMemberships.userId, existingUser.id),
        ),
      )
      .limit(1);

    if (existingMembership?.status === 'active') {
      throw new WorkspaceActionError('That user is already a member of this workspace.', 409);
    }

    const membershipId = existingMembership?.id ?? randomUUID();
    if (existingMembership) {
      await tx
        .update(workspaceMemberships)
        .set({
          role: input.role,
          status: 'active',
          joinedAt: now,
          updatedAt: now,
        })
        .where(eq(workspaceMemberships.id, existingMembership.id));
    } else {
      await tx.insert(workspaceMemberships).values({
        id: membershipId,
        workspaceId: input.workspaceId,
        userId: existingUser.id,
        role: input.role,
        status: 'active',
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.invitedByMembershipId,
      action: 'workspace.member_added',
      subjectType: 'workspace_membership',
      subjectId: membershipId,
      safeDiff: { userId: existingUser.id, role: input.role },
      createdAt: now,
    });

    return {
      addedDirectly: true as const,
      member: {
        membershipId,
        userId: existingUser.id,
        displayName: existingUser.displayName,
        email: existingUser.email,
        role: input.role,
        joinedAt: now.toISOString(),
        isCurrentUser: false,
      },
    };
  });
}

export async function revokeWorkspaceInvitation(
  input: {
    workspaceId: string;
    invitationId: string;
    actorMembershipId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<boolean> {
  const now = input.now ?? new Date();
  return database.transaction(async (tx) => {
    const updated = await tx
      .update(workspaceInvitations)
      .set({ revokedAt: now })
      .where(
        and(
          eq(workspaceInvitations.id, input.invitationId),
          eq(workspaceInvitations.workspaceId, input.workspaceId),
          isNull(workspaceInvitations.revokedAt),
        ),
      )
      .returning({ id: workspaceInvitations.id });

    if (updated.length === 0) return false;

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.actorMembershipId,
      action: 'workspace.invitation_revoked',
      subjectType: 'workspace_invitation',
      subjectId: input.invitationId,
      safeDiff: { revoked: true },
      createdAt: now,
    });
    return true;
  });
}

export async function updateWorkspaceMemberRole(
  input: {
    workspaceId: string;
    targetMembershipId: string;
    nextRole: WorkspaceRole;
    actorMembershipId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ membershipId: string; role: WorkspaceRole }> {
  const now = input.now ?? new Date();
  return database.transaction(async (tx) => {
    const [target] = await tx
      .select({
        id: workspaceMemberships.id,
        role: workspaceMemberships.role,
        status: workspaceMemberships.status,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.id, input.targetMembershipId),
          eq(workspaceMemberships.workspaceId, input.workspaceId),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .limit(1);

    if (!target) {
      throw new WorkspaceActionError('Workspace member not found.', 404);
    }

    const currentRole = normalizeWorkspaceRole(target.role);
    if (currentRole === 'owner' && input.nextRole !== 'owner') {
      const [ownerCountRow] = await tx
        .select({ total: count() })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.status, 'active'),
            eq(workspaceMemberships.role, 'owner'),
          ),
        );
      if (Number(ownerCountRow?.total ?? 0) <= 1) {
        throw new WorkspaceActionError(
          'A shared workspace must keep at least one owner. Promote another member to owner first.',
          400,
        );
      }
    }

    await tx
      .update(workspaceMemberships)
      .set({ role: input.nextRole, updatedAt: now })
      .where(eq(workspaceMemberships.id, target.id));

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.actorMembershipId,
      action: 'workspace.member_role_updated',
      subjectType: 'workspace_membership',
      subjectId: target.id,
      safeDiff: { previousRole: currentRole, nextRole: input.nextRole },
      createdAt: now,
    });

    return { membershipId: target.id, role: input.nextRole };
  });
}

export async function removeWorkspaceMember(
  input: {
    workspaceId: string;
    targetMembershipId: string;
    actorMembershipId: string;
    actorRole: WorkspaceRole;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ removedSelf: boolean; fallbackWorkspaceId: string | null }> {
  const now = input.now ?? new Date();
  return database.transaction(async (tx) => {
    const [ws] = await tx
      .select({ kind: workspaces.kind })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId))
      .limit(1);

    if (!ws || ws.kind !== 'shared') {
      throw new WorkspaceActionError('Cannot remove members from a personal workspace.', 400);
    }

    const [target] = await tx
      .select({
        id: workspaceMemberships.id,
        userId: workspaceMemberships.userId,
        role: workspaceMemberships.role,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.id, input.targetMembershipId),
          eq(workspaceMemberships.workspaceId, input.workspaceId),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .limit(1);

    if (!target) {
      throw new WorkspaceActionError('Workspace member not found.', 404);
    }

    const removedSelf = target.id === input.actorMembershipId;
    if (!removedSelf && input.actorRole !== 'owner') {
      throw new WorkspaceActionError('Only a workspace owner can remove other members.', 403);
    }

    if (normalizeWorkspaceRole(target.role) === 'owner') {
      const [ownerCountRow] = await tx
        .select({ total: count() })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.status, 'active'),
            eq(workspaceMemberships.role, 'owner'),
          ),
        );
      if (Number(ownerCountRow?.total ?? 0) <= 1) {
        throw new WorkspaceActionError(
          'Cannot remove the sole owner of a workspace. Promote another owner or archive the workspace instead.',
          400,
        );
      }
    }

    await tx
      .update(workspaceMemberships)
      .set({ status: 'removed', updatedAt: now })
      .where(eq(workspaceMemberships.id, target.id));

    let fallbackWorkspaceId: string | null = null;
    if (removedSelf) {
      const [fallback] = await tx
        .select({
          workspaceId: workspaceMemberships.workspaceId,
          membershipId: workspaceMemberships.id,
        })
        .from(workspaceMemberships)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
        .where(
          and(
            eq(workspaceMemberships.userId, target.userId),
            ne(workspaceMemberships.workspaceId, input.workspaceId),
            eq(workspaceMemberships.status, 'active'),
            eq(workspaces.status, 'active'),
          ),
        )
        .orderBy(asc(workspaces.kind))
        .limit(1);

      if (fallback) {
        fallbackWorkspaceId = fallback.workspaceId;
        await tx
          .update(authSessions)
          .set({
            workspaceId: fallback.workspaceId,
            membershipId: fallback.membershipId,
            lastSeenAt: now,
          })
          .where(
            and(
              eq(authSessions.workspaceId, input.workspaceId),
              eq(authSessions.userId, target.userId),
              isNull(authSessions.revokedAt),
            ),
          );
      }
    }

    await tx
      .update(authSessions)
      .set({ revokedAt: now, revocationReason: 'Removed from workspace' })
      .where(
        and(
          eq(authSessions.workspaceId, input.workspaceId),
          eq(authSessions.userId, target.userId),
          isNull(authSessions.revokedAt),
        ),
      );

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      actorType: 'membership',
      actorMembershipId: input.actorMembershipId,
      action: removedSelf ? 'workspace.member_left' : 'workspace.member_removed',
      subjectType: 'workspace_membership',
      subjectId: target.id,
      safeDiff: { removedUserId: target.userId, removedSelf },
      createdAt: now,
    });

    return { removedSelf, fallbackWorkspaceId };
  });
}

export async function previewWorkspaceInvitation(
  input: {
    token: string;
    authSecret: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<InvitationPreview> {
  const now = input.now ?? new Date();
  if (!input.token || input.token.length > 256) {
    return { valid: false, reason: 'This invitation link is invalid.' };
  }

  const tokenHash = hashInvitationToken(input.authSecret, input.token);
  const [row] = await database
    .select({
      id: workspaceInvitations.id,
      role: workspaceInvitations.role,
      emailNormalized: workspaceInvitations.emailNormalized,
      maxUses: workspaceInvitations.maxUses,
      useCount: workspaceInvitations.useCount,
      expiresAt: workspaceInvitations.expiresAt,
      revokedAt: workspaceInvitations.revokedAt,
      workspaceName: workspaces.name,
      workspaceStatus: workspaces.status,
      invitedByName: users.displayName,
    })
    .from(workspaceInvitations)
    .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaceInvitations.workspaceId),
        eq(workspaceMemberships.id, workspaceInvitations.invitedByMembershipId),
      ),
    )
    .innerJoin(users, eq(users.id, workspaceMemberships.userId))
    .where(eq(workspaceInvitations.tokenHash, tokenHash))
    .limit(1);

  if (!row || row.workspaceStatus !== 'active') {
    return { valid: false, reason: 'This invitation link could not be found.' };
  }
  if (row.revokedAt) {
    return { valid: false, reason: 'This invitation link has been revoked by the workspace owner.' };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { valid: false, reason: 'This invitation link has expired.' };
  }
  if (row.useCount >= row.maxUses) {
    return { valid: false, reason: 'This invitation link has already been used.' };
  }

  return {
    valid: true,
    workspaceName: row.workspaceName,
    role: normalizeWorkspaceRole(row.role),
    invitedByName: row.invitedByName,
    restrictedEmail: row.emailNormalized ? maskEmailHint(row.emailNormalized) : null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

export async function acceptWorkspaceInvitation(
  input: {
    token: string;
    userId: string;
    currentSessionId: string;
    authSecret: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{
  actor: ActorContext;
  workspaceName: string;
  role: WorkspaceRole;
}> {
  const now = input.now ?? new Date();
  if (!input.token || input.token.length > 256) {
    throw new WorkspaceActionError('This invitation link is invalid.', 400);
  }

  const tokenHash = hashInvitationToken(input.authSecret, input.token);

  return database.transaction(async (tx) => {
    const [invite] = await tx
      .select({
        id: workspaceInvitations.id,
        workspaceId: workspaceInvitations.workspaceId,
        emailNormalized: workspaceInvitations.emailNormalized,
        role: workspaceInvitations.role,
        maxUses: workspaceInvitations.maxUses,
        useCount: workspaceInvitations.useCount,
        expiresAt: workspaceInvitations.expiresAt,
        revokedAt: workspaceInvitations.revokedAt,
        workspaceName: workspaces.name,
        workspaceStatus: workspaces.status,
      })
      .from(workspaceInvitations)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
      .where(eq(workspaceInvitations.tokenHash, tokenHash))
      .limit(1);

    if (!invite || invite.workspaceStatus !== 'active') {
      throw new WorkspaceActionError('This invitation link could not be found.', 404);
    }
    if (invite.revokedAt) {
      throw new WorkspaceActionError('This invitation link has been revoked.', 410);
    }
    if (invite.expiresAt.getTime() <= now.getTime()) {
      throw new WorkspaceActionError('This invitation link has expired.', 410);
    }
    if (invite.useCount >= invite.maxUses) {
      throw new WorkspaceActionError('This invitation link has reached its maximum uses.', 410);
    }

    const [claimingUser] = await tx
      .select({ id: users.id, emailNormalized: users.emailNormalized, status: users.status })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1);

    if (!claimingUser || claimingUser.status !== 'active') {
      throw new WorkspaceActionError('Your user account is not active.', 403);
    }

    if (
      invite.emailNormalized &&
      normalizeEmail(claimingUser.emailNormalized) !== normalizeEmail(invite.emailNormalized)
    ) {
      throw new WorkspaceActionError(
        `This invitation is restricted to ${maskEmailHint(invite.emailNormalized)}. Please sign in with that email address.`,
        403,
      );
    }

    const [existingMembership] = await tx
      .select({
        id: workspaceMemberships.id,
        status: workspaceMemberships.status,
        role: workspaceMemberships.role,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, invite.workspaceId),
          eq(workspaceMemberships.userId, input.userId),
        ),
      )
      .limit(1);

    const inviteRole = normalizeWorkspaceRole(invite.role);
    let membershipId: string;
    let effectiveRole: WorkspaceRole;

    if (existingMembership?.status === 'active') {
      membershipId = existingMembership.id;
      effectiveRole = normalizeWorkspaceRole(existingMembership.role);
    } else if (existingMembership) {
      membershipId = existingMembership.id;
      effectiveRole = inviteRole;
      await tx
        .update(workspaceMemberships)
        .set({ role: inviteRole, status: 'active', joinedAt: now, updatedAt: now })
        .where(eq(workspaceMemberships.id, existingMembership.id));
      await tx
        .update(workspaceInvitations)
        .set({ useCount: invite.useCount + 1 })
        .where(eq(workspaceInvitations.id, invite.id));
    } else {
      membershipId = randomUUID();
      effectiveRole = inviteRole;
      await tx.insert(workspaceMemberships).values({
        id: membershipId,
        workspaceId: invite.workspaceId,
        userId: input.userId,
        role: inviteRole,
        status: 'active',
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });
      await tx
        .update(workspaceInvitations)
        .set({ useCount: invite.useCount + 1 })
        .where(eq(workspaceInvitations.id, invite.id));
    }

    await tx
      .update(authSessions)
      .set({
        workspaceId: invite.workspaceId,
        membershipId,
        lastSeenAt: now,
      })
      .where(
        and(
          eq(authSessions.id, input.currentSessionId),
          eq(authSessions.userId, input.userId),
          isNull(authSessions.revokedAt),
        ),
      );

    await tx.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: invite.workspaceId,
      actorType: 'membership',
      actorMembershipId: membershipId,
      action: 'workspace.invitation_accepted',
      subjectType: 'workspace_invitation',
      subjectId: invite.id,
      safeDiff: { role: effectiveRole },
      createdAt: now,
    });

    return {
      actor: {
        workspaceId: invite.workspaceId,
        userId: input.userId,
        membershipId,
        role: effectiveRole,
        workspaceKind: 'shared',
        workspaceName: invite.workspaceName,
      },
      workspaceName: invite.workspaceName,
      role: effectiveRole,
    };
  });
}
