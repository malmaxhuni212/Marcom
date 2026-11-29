import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import { LOCAL_USER_ID, LOCAL_WORKSPACE_ID, type ActorContext, type WorkspaceKind, type WorkspaceRole } from '@/db/local-actor';
import {
  auditEvents,
  campaignConfigVersions,
  campaignInvitations,
  campaignMemberships,
  campaigns,
  storedFiles,
  users,
  workspaceMemberships,
  workspaces,
} from '@/db/schema';
import { validateEmail } from './password';
import { normalizeWorkspaceRole } from './permissions';
import {
  generateRawInvitationToken,
  hashInvitationToken,
  maskEmailHint,
} from './workspaces';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_INVITE_TTL_DAYS = 7;
const MAX_INVITE_TTL_DAYS = 30;

export class CampaignShareError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CampaignShareError';
    this.status = status;
  }
}

export interface CampaignMemberItem {
  userId: string;
  membershipId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: string | null;
  isCurrentUser: boolean;
  isProjectCreator: boolean;
  source: 'campaign' | 'workspace';
}

export interface CampaignInvitationItem {
  id: string;
  email: string | null;
  role: WorkspaceRole;
  maxUses: number;
  useCount: number;
  expiresAt: string;
  createdAt: string;
  invitedByName: string;
}

export interface CampaignInvitationPreview {
  valid: boolean;
  kind?: 'campaign';
  reason?: string;
  campaignId?: string;
  campaignName?: string;
  workspaceName?: string;
  role?: WorkspaceRole;
  invitedByName?: string;
  restrictedEmail?: string | null;
  expiresAt?: string;
}

export interface ResolvedCampaignAccess {
  campaignId: string;
  campaignTitle: string;
  campaignWorkspaceId: string;
  campaignWorkspaceKind: WorkspaceKind;
  role: WorkspaceRole;
  actor: ActorContext;
  isShared: boolean;
  memberCount: number;
}

export interface AccessibleCampaignRow {
  campaign: typeof campaigns.$inferSelect;
  config: typeof campaignConfigVersions.$inferSelect | null;
  ownerWorkspaceId: string;
  workspaceKind: WorkspaceKind;
  role: WorkspaceRole;
  isShared: boolean;
  memberCount: number;
}

async function resolveOwnerMembershipId(
  campaignWorkspaceId: string,
  ownerMembershipId: string | null,
  database: MarcomDatabase,
): Promise<string | null> {
  if (ownerMembershipId) return ownerMembershipId;
  const [fallback] = await database
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, campaignWorkspaceId),
        eq(workspaceMemberships.status, 'active'),
      ),
    )
    .orderBy(asc(workspaceMemberships.createdAt))
    .limit(1);
  return fallback?.id ?? null;
}

async function computeCampaignSharingMeta(
  campaignId: string,
  campaignWorkspaceId: string,
  campaignWorkspaceKind: WorkspaceKind,
  database: MarcomDatabase,
): Promise<{ memberCount: number; isShared: boolean }> {
  const [wsMembers, campMembers] = await Promise.all([
    database
      .select({ userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .innerJoin(users, eq(users.id, workspaceMemberships.userId))
      .where(
        and(
          eq(workspaceMemberships.workspaceId, campaignWorkspaceId),
          eq(workspaceMemberships.status, 'active'),
          eq(users.status, 'active'),
          ne(users.authMethod, 'local_actor'),
        ),
      ),
    database
      .select({ userId: campaignMemberships.userId })
      .from(campaignMemberships)
      .innerJoin(users, eq(users.id, campaignMemberships.userId))
      .where(
        and(
          eq(campaignMemberships.campaignId, campaignId),
          eq(campaignMemberships.status, 'active'),
          eq(users.status, 'active'),
        ),
      ),
  ]);

  const uniqueUsers = new Set<string>();
  for (const row of wsMembers) uniqueUsers.add(row.userId);
  for (const row of campMembers) uniqueUsers.add(row.userId);

  const memberCount = Math.max(1, uniqueUsers.size);
  const isShared =
    memberCount > 1 ||
    (campaignWorkspaceKind === 'shared' && campaignWorkspaceId !== LOCAL_WORKSPACE_ID);

  return { memberCount, isShared };
}

/**
 * Ensures individual registered users always create new campaigns in their own
 * Personal workspace (so projects start Personal and auto-become Shared when
 * teammates join), while keeping the legacy Shared Team Pilot account
 * (LOCAL_WORKSPACE_ID) 100% untouched.
 */
export async function resolveCreateCampaignActor(
  actor: ActorContext,
  database: MarcomDatabase = getDatabase(),
): Promise<ActorContext> {
  if (actor.workspaceKind === 'personal') {
    return actor;
  }
  if (actor.workspaceId === LOCAL_WORKSPACE_ID) {
    return actor;
  }

  const [personal] = await database
    .select({
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      membershipId: workspaceMemberships.id,
      role: workspaceMemberships.role,
    })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
    .where(
      and(
        eq(workspaceMemberships.userId, actor.userId),
        eq(workspaceMemberships.status, 'active'),
        eq(workspaces.kind, 'personal'),
        eq(workspaces.status, 'active'),
      ),
    )
    .limit(1);

  if (!personal) return actor;

  return {
    workspaceId: personal.workspaceId,
    userId: actor.userId,
    membershipId: personal.membershipId,
    role: 'owner',
    workspaceKind: 'personal',
    workspaceName: personal.workspaceName,
  };
}

/**
 * Resolves whether `actor` can access `campaignId` and returns a campaign-scoped
 * ActorContext whose `workspaceId` & `membershipId` satisfy every PostgreSQL
 * foreign key in the campaign's owning workspace while strictly enforcing the
 * user's campaign-level role (`owner` | `editor` | `viewer`).
 */
export async function resolveCampaignActorAccess(
  actor: ActorContext,
  campaignId: string,
  database: MarcomDatabase = getDatabase(),
): Promise<ResolvedCampaignAccess | null> {
  if (!UUID_REGEX.test(campaignId)) return null;

  const [row] = await database
    .select({
      id: campaigns.id,
      title: campaigns.title,
      workspaceId: campaigns.workspaceId,
      ownerMembershipId: campaigns.ownerMembershipId,
      status: campaigns.status,
      workspaceKind: workspaces.kind,
      workspaceName: workspaces.name,
      workspaceStatus: workspaces.status,
    })
    .from(campaigns)
    .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
    .where(and(eq(campaigns.id, campaignId), ne(campaigns.status, 'archived')))
    .limit(1);

  if (!row || row.workspaceStatus !== 'active') return null;

  const campaignWorkspaceKind: WorkspaceKind =
    row.workspaceKind === 'personal' ? 'personal' : 'shared';

  // Fast path: campaign lives in the actor's active workspace (covers Personal
  // owner AND legacy Shared Team Pilot LOCAL_WORKSPACE_ID with zero overhead).
  if (row.workspaceId === actor.workspaceId) {
    let effectiveRole: WorkspaceRole =
      campaignWorkspaceKind === 'personal' ? 'owner' : normalizeWorkspaceRole(actor.role);

    if (actor.userId !== LOCAL_USER_ID && campaignWorkspaceKind === 'shared') {
      const [explicitOverride] = await database
        .select({ role: campaignMemberships.role })
        .from(campaignMemberships)
        .where(
          and(
            eq(campaignMemberships.campaignId, row.id),
            eq(campaignMemberships.userId, actor.userId),
            eq(campaignMemberships.status, 'active'),
          ),
        )
        .limit(1);
      if (explicitOverride) {
        effectiveRole = normalizeWorkspaceRole(explicitOverride.role);
      }
    }

    const { memberCount, isShared } = await computeCampaignSharingMeta(
      row.id,
      row.workspaceId,
      campaignWorkspaceKind,
      database,
    );

    return {
      campaignId: row.id,
      campaignTitle: row.title,
      campaignWorkspaceId: row.workspaceId,
      campaignWorkspaceKind,
      role: effectiveRole,
      isShared,
      memberCount,
      actor: {
        ...actor,
        role: effectiveRole,
        workspaceKind: campaignWorkspaceKind,
        workspaceName: row.workspaceName,
      },
    };
  }

  // Cross-workspace access: check explicit campaign membership OR another
  // active workspace membership belonging to this user.
  const [[campMembership], [wsMembership]] = await Promise.all([
    database
      .select({
        id: campaignMemberships.id,
        role: campaignMemberships.role,
      })
      .from(campaignMemberships)
      .where(
        and(
          eq(campaignMemberships.campaignId, row.id),
          eq(campaignMemberships.userId, actor.userId),
          eq(campaignMemberships.status, 'active'),
        ),
      )
      .limit(1),
    database
      .select({
        id: workspaceMemberships.id,
        role: workspaceMemberships.role,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, row.workspaceId),
          eq(workspaceMemberships.userId, actor.userId),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .limit(1),
  ]);

  if (!campMembership && !wsMembership) {
    return null;
  }

  const effectiveRole: WorkspaceRole = wsMembership
    ? campaignWorkspaceKind === 'personal'
      ? 'owner'
      : campMembership
        ? normalizeWorkspaceRole(campMembership.role)
        : normalizeWorkspaceRole(wsMembership.role)
    : normalizeWorkspaceRole(campMembership!.role);

  const dbMembershipId =
    wsMembership?.id ??
    (await resolveOwnerMembershipId(row.workspaceId, row.ownerMembershipId, database));

  if (!dbMembershipId) return null;

  const { memberCount, isShared } = await computeCampaignSharingMeta(
    row.id,
    row.workspaceId,
    campaignWorkspaceKind,
    database,
  );

  return {
    campaignId: row.id,
    campaignTitle: row.title,
    campaignWorkspaceId: row.workspaceId,
    campaignWorkspaceKind,
    role: effectiveRole,
    isShared,
    memberCount,
    actor: {
      workspaceId: row.workspaceId,
      userId: actor.userId,
      membershipId: dbMembershipId,
      role: effectiveRole,
      // Mark as 'shared' for non-owners so hasActorPermission enforces role strictly
      workspaceKind: wsMembership && campaignWorkspaceKind === 'personal' ? 'personal' : 'shared',
      workspaceName: row.title,
    },
  };
}

/**
 * Resolves access to a stored brief source file, including when the file is
 * attached to a campaign shared with `actor`.
 */
export async function resolveSourceFileActorAccess(
  actor: ActorContext,
  storedFileId: string,
  database: MarcomDatabase = getDatabase(),
): Promise<ActorContext | null> {
  if (!UUID_REGEX.test(storedFileId)) return null;

  const [file] = await database
    .select({
      id: storedFiles.id,
      workspaceId: storedFiles.workspaceId,
      campaignId: storedFiles.campaignId,
    })
    .from(storedFiles)
    .where(and(eq(storedFiles.id, storedFileId), ne(storedFiles.status, 'deleted')))
    .limit(1);

  if (!file) return null;

  if (file.workspaceId === actor.workspaceId) {
    return actor;
  }

  if (file.campaignId) {
    const campaignAccess = await resolveCampaignActorAccess(actor, file.campaignId, database);
    if (campaignAccess) {
      return campaignAccess.actor;
    }
  }

  // Fallback: check if user belongs to the file's owning workspace (e.g., personal workspace upload before attach)
  const [wsMembership] = await database
    .select({
      id: workspaceMemberships.id,
      role: workspaceMemberships.role,
    })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, file.workspaceId),
        eq(workspaceMemberships.userId, actor.userId),
        eq(workspaceMemberships.status, 'active'),
      ),
    )
    .limit(1);

  if (!wsMembership) return null;

  return {
    ...actor,
    workspaceId: file.workspaceId,
    membershipId: wsMembership.id,
    role: normalizeWorkspaceRole(wsMembership.role),
  };
}

/**
 * Lists all non-archived campaigns accessible to `actor`:
 *  - Campaigns in any active workspace `actor` belongs to (Personal, Legacy Pilot, or legacy Shared)
 *  - Campaigns shared directly with `actor` via `campaign_memberships`
 *
 * Annotated with accurate `role`, `isShared`, and `memberCount`.
 */
export async function listAccessibleCampaignRows(
  actor: ActorContext,
  database: MarcomDatabase = getDatabase(),
): Promise<AccessibleCampaignRow[]> {
  // Legacy local pilot fallback actor (unauthenticated local mode)
  if (actor.workspaceId === LOCAL_WORKSPACE_ID && actor.userId === LOCAL_USER_ID) {
    const rows = await database
      .select({
        campaign: campaigns,
        config: campaignConfigVersions,
        workspaceKind: workspaces.kind,
      })
      .from(campaigns)
      .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
      .leftJoin(campaignConfigVersions, eq(campaignConfigVersions.id, campaigns.activeConfigVersionId))
      .where(and(eq(campaigns.workspaceId, LOCAL_WORKSPACE_ID), ne(campaigns.status, 'archived')))
      .orderBy(desc(campaigns.updatedAt));

    return rows.map((row) => ({
      campaign: row.campaign,
      config: row.config,
      ownerWorkspaceId: row.campaign.workspaceId,
      workspaceKind: 'shared',
      role: 'owner',
      isShared: false,
      memberCount: 1,
    }));
  }

  // Gather all active workspaces and direct campaign memberships for this user
  const [wsMembershipRows, directCampaignRows] = await Promise.all([
    database
      .select({
        workspaceId: workspaceMemberships.workspaceId,
        role: workspaceMemberships.role,
        workspaceKind: workspaces.kind,
      })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
      .where(
        and(
          eq(workspaceMemberships.userId, actor.userId),
          eq(workspaceMemberships.status, 'active'),
          eq(workspaces.status, 'active'),
        ),
      ),
    database
      .select({
        campaignId: campaignMemberships.campaignId,
        role: campaignMemberships.role,
      })
      .from(campaignMemberships)
      .where(
        and(
          eq(campaignMemberships.userId, actor.userId),
          eq(campaignMemberships.status, 'active'),
        ),
      ),
  ]);

  const wsRoleByWorkspaceId = new Map<string, { role: WorkspaceRole; kind: WorkspaceKind }>();
  for (const row of wsMembershipRows) {
    const kind: WorkspaceKind = row.workspaceKind === 'personal' ? 'personal' : 'shared';
    wsRoleByWorkspaceId.set(row.workspaceId, {
      role: kind === 'personal' ? 'owner' : normalizeWorkspaceRole(row.role),
      kind,
    });
  }

  const directRoleByCampaignId = new Map<string, WorkspaceRole>();
  for (const row of directCampaignRows) {
    directRoleByCampaignId.set(row.campaignId, normalizeWorkspaceRole(row.role));
  }

  const workspaceIds = Array.from(wsRoleByWorkspaceId.keys());
  const sharedCampaignIds = Array.from(directRoleByCampaignId.keys());

  if (workspaceIds.length === 0 && sharedCampaignIds.length === 0) {
    return [];
  }

  const accessFilter =
    workspaceIds.length > 0 && sharedCampaignIds.length > 0
      ? or(
          inArray(campaigns.workspaceId, workspaceIds),
          inArray(campaigns.id, sharedCampaignIds),
        )
      : workspaceIds.length > 0
        ? inArray(campaigns.workspaceId, workspaceIds)
        : inArray(campaigns.id, sharedCampaignIds);

  const rows = await database
    .select({
      campaign: campaigns,
      config: campaignConfigVersions,
      workspaceKind: workspaces.kind,
    })
    .from(campaigns)
    .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
    .leftJoin(campaignConfigVersions, eq(campaignConfigVersions.id, campaigns.activeConfigVersionId))
    .where(and(accessFilter, ne(campaigns.status, 'archived'), eq(workspaces.status, 'active')))
    .orderBy(desc(campaigns.updatedAt));

  if (rows.length === 0) return [];

  const resultWorkspaceIds = Array.from(new Set(rows.map((r) => r.campaign.workspaceId)));
  const resultCampaignIds = rows.map((r) => r.campaign.id);

  const [allWsMembers, allCampMembers] = await Promise.all([
    database
      .select({
        workspaceId: workspaceMemberships.workspaceId,
        userId: workspaceMemberships.userId,
      })
      .from(workspaceMemberships)
      .innerJoin(users, eq(users.id, workspaceMemberships.userId))
      .where(
        and(
          inArray(workspaceMemberships.workspaceId, resultWorkspaceIds),
          eq(workspaceMemberships.status, 'active'),
          eq(users.status, 'active'),
          ne(users.authMethod, 'local_actor'),
        ),
      ),
    database
      .select({
        campaignId: campaignMemberships.campaignId,
        userId: campaignMemberships.userId,
      })
      .from(campaignMemberships)
      .innerJoin(users, eq(users.id, campaignMemberships.userId))
      .where(
        and(
          inArray(campaignMemberships.campaignId, resultCampaignIds),
          eq(campaignMemberships.status, 'active'),
          eq(users.status, 'active'),
        ),
      ),
  ]);

  const wsUsersMap = new Map<string, Set<string>>();
  for (const row of allWsMembers) {
    const set = wsUsersMap.get(row.workspaceId) ?? new Set<string>();
    set.add(row.userId);
    wsUsersMap.set(row.workspaceId, set);
  }

  const campUsersMap = new Map<string, Set<string>>();
  for (const row of allCampMembers) {
    const set = campUsersMap.get(row.campaignId) ?? new Set<string>();
    set.add(row.userId);
    campUsersMap.set(row.campaignId, set);
  }

  return rows.map((row) => {
    const kind: WorkspaceKind = row.workspaceKind === 'personal' ? 'personal' : 'shared';
    const wsUsers = wsUsersMap.get(row.campaign.workspaceId) ?? new Set<string>();
    const campUsers = campUsersMap.get(row.campaign.id) ?? new Set<string>();
    const combined = new Set<string>([...wsUsers, ...campUsers]);
    const memberCount = Math.max(1, combined.size);

    const wsAccess = wsRoleByWorkspaceId.get(row.campaign.workspaceId);
    const directRole = directRoleByCampaignId.get(row.campaign.id);
    const role: WorkspaceRole = wsAccess
      ? wsAccess.kind === 'personal'
        ? 'owner'
        : directRole ?? wsAccess.role
      : directRole ?? 'viewer';

    const isShared =
      memberCount > 1 ||
      (kind === 'shared' && row.campaign.workspaceId !== LOCAL_WORKSPACE_ID) ||
      !wsAccess;

    return {
      campaign: row.campaign,
      config: row.config,
      ownerWorkspaceId: row.campaign.workspaceId,
      workspaceKind: kind,
      role,
      isShared,
      memberCount,
    };
  });
}

export async function listCampaignMembersAndInvitations(
  campaignId: string,
  currentUserId: string,
  includeInvitations: boolean,
  database: MarcomDatabase = getDatabase(),
  now: Date = new Date(),
): Promise<{
  campaignId: string;
  campaignName: string;
  isShared: boolean;
  memberCount: number;
  members: CampaignMemberItem[];
  invitations: CampaignInvitationItem[];
}> {
  const [campaign] = await database
    .select({
      id: campaigns.id,
      title: campaigns.title,
      workspaceId: campaigns.workspaceId,
      ownerMembershipId: campaigns.ownerMembershipId,
      workspaceKind: workspaces.kind,
    })
    .from(campaigns)
    .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
    .where(and(eq(campaigns.id, campaignId), ne(campaigns.status, 'archived')))
    .limit(1);

  if (!campaign) {
    throw new CampaignShareError('Project not found.', 404);
  }

  const [wsMemberRows, campMemberRows] = await Promise.all([
    database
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
          eq(workspaceMemberships.workspaceId, campaign.workspaceId),
          eq(workspaceMemberships.status, 'active'),
          eq(users.status, 'active'),
          ne(users.authMethod, 'local_actor'),
        ),
      )
      .orderBy(asc(workspaceMemberships.createdAt)),
    database
      .select({
        membershipId: campaignMemberships.id,
        userId: users.id,
        displayName: users.displayName,
        email: users.email,
        role: campaignMemberships.role,
        joinedAt: campaignMemberships.joinedAt,
      })
      .from(campaignMemberships)
      .innerJoin(users, eq(users.id, campaignMemberships.userId))
      .where(
        and(
          eq(campaignMemberships.campaignId, campaignId),
          eq(campaignMemberships.status, 'active'),
          eq(users.status, 'active'),
        ),
      )
      .orderBy(asc(campaignMemberships.createdAt)),
  ]);

  const byUserId = new Map<string, CampaignMemberItem>();

  for (const row of wsMemberRows) {
    const isCreator =
      campaign.workspaceKind === 'personal' ||
      row.membershipId === campaign.ownerMembershipId;
    byUserId.set(row.userId, {
      userId: row.userId,
      membershipId: row.membershipId,
      displayName: row.displayName,
      email: row.email,
      role: campaign.workspaceKind === 'personal' ? 'owner' : normalizeWorkspaceRole(row.role),
      joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
      isCurrentUser: row.userId === currentUserId,
      isProjectCreator: isCreator,
      source: 'workspace',
    });
  }

  for (const row of campMemberRows) {
    const existing = byUserId.get(row.userId);
    if (existing) {
      // Keep workspace creator as owner, otherwise honor explicit campaign role
      if (!existing.isProjectCreator) {
        existing.role = normalizeWorkspaceRole(row.role);
        existing.source = 'campaign';
      }
      continue;
    }
    byUserId.set(row.userId, {
      userId: row.userId,
      membershipId: row.membershipId,
      displayName: row.displayName,
      email: row.email,
      role: normalizeWorkspaceRole(row.role),
      joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
      isCurrentUser: row.userId === currentUserId,
      isProjectCreator: false,
      source: 'campaign',
    });
  }

  const members = Array.from(byUserId.values());
  const memberCount = Math.max(1, members.length);
  const isShared =
    memberCount > 1 ||
    (campaign.workspaceKind === 'shared' && campaign.workspaceId !== LOCAL_WORKSPACE_ID);

  if (!includeInvitations) {
    return {
      campaignId: campaign.id,
      campaignName: campaign.title,
      isShared,
      memberCount,
      members,
      invitations: [],
    };
  }

  const inviteRows = await database
    .select({
      id: campaignInvitations.id,
      emailNormalized: campaignInvitations.emailNormalized,
      role: campaignInvitations.role,
      maxUses: campaignInvitations.maxUses,
      useCount: campaignInvitations.useCount,
      expiresAt: campaignInvitations.expiresAt,
      createdAt: campaignInvitations.createdAt,
      invitedByName: users.displayName,
    })
    .from(campaignInvitations)
    .innerJoin(users, eq(users.id, campaignInvitations.invitedByUserId))
    .where(
      and(
        eq(campaignInvitations.campaignId, campaignId),
        isNull(campaignInvitations.revokedAt),
        gt(campaignInvitations.expiresAt, now),
        lt(campaignInvitations.useCount, campaignInvitations.maxUses),
      ),
    )
    .orderBy(asc(campaignInvitations.createdAt));

  const invitations: CampaignInvitationItem[] = inviteRows.map((row) => ({
    id: row.id,
    email: row.emailNormalized,
    role: normalizeWorkspaceRole(row.role),
    maxUses: row.maxUses,
    useCount: row.useCount,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    invitedByName: row.invitedByName,
  }));

  return {
    campaignId: campaign.id,
    campaignName: campaign.title,
    isShared,
    memberCount,
    members,
    invitations,
  };
}

export async function createCampaignInvitation(
  input: {
    campaignId: string;
    invitedByUserId: string;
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
  invitation: CampaignInvitationItem;
}> {
  const now = input.now ?? new Date();
  const emailNormalized = input.email?.trim() ? validateEmail(input.email) : null;
  const maxUses = Math.min(25, Math.max(1, Math.floor(input.maxUses ?? 5)));
  const expiresInDays = Math.min(
    MAX_INVITE_TTL_DAYS,
    Math.max(1, Math.floor(input.expiresInDays ?? DEFAULT_INVITE_TTL_DAYS)),
  );
  const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);
  const rawToken = generateRawInvitationToken();
  const tokenHash = hashInvitationToken(input.authSecret, rawToken);
  const invitationId = randomUUID();

  return database.transaction(async (tx) => {
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        workspaceId: campaigns.workspaceId,
        ownerMembershipId: campaigns.ownerMembershipId,
      })
      .from(campaigns)
      .where(and(eq(campaigns.id, input.campaignId), ne(campaigns.status, 'archived')))
      .limit(1);

    if (!campaign) {
      throw new CampaignShareError('Project not found.', 404);
    }

    const [inviter] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, input.invitedByUserId))
      .limit(1);

    await tx.insert(campaignInvitations).values({
      id: invitationId,
      campaignId: campaign.id,
      workspaceId: campaign.workspaceId,
      invitedByUserId: input.invitedByUserId,
      emailNormalized,
      role: input.role,
      tokenHash,
      maxUses,
      useCount: 0,
      expiresAt,
      createdAt: now,
    });

    const auditMembershipId = await resolveOwnerMembershipId(
      campaign.workspaceId,
      campaign.ownerMembershipId,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: campaign.workspaceId,
        campaignId: campaign.id,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.invitation_created',
        subjectType: 'campaign_invitation',
        subjectId: invitationId,
        safeDiff: {
          invitedByUserId: input.invitedByUserId,
          role: input.role,
          maxUses,
          hasEmailRestriction: Boolean(emailNormalized),
        },
        createdAt: now,
      });
    }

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
        invitedByName: inviter?.displayName ?? 'Project Owner',
      },
    };
  });
}

export async function addOrInviteCampaignMemberByEmail(
  input: {
    campaignId: string;
    invitedByUserId: string;
    email: string;
    role: WorkspaceRole;
    authSecret: string;
    appOrigin: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<
  | { addedDirectly: true; member: CampaignMemberItem; isShared: boolean; memberCount: number }
  | { addedDirectly: false; inviteUrl: string; invitation: CampaignInvitationItem }
> {
  const now = input.now ?? new Date();
  const emailNormalized = validateEmail(input.email);

  const [campaign] = await database
    .select({
      id: campaigns.id,
      workspaceId: campaigns.workspaceId,
      ownerMembershipId: campaigns.ownerMembershipId,
      workspaceKind: workspaces.kind,
    })
    .from(campaigns)
    .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
    .where(and(eq(campaigns.id, input.campaignId), ne(campaigns.status, 'archived')))
    .limit(1);

  if (!campaign) {
    throw new CampaignShareError('Project not found.', 404);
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
    const invite = await createCampaignInvitation(
      {
        campaignId: input.campaignId,
        invitedByUserId: input.invitedByUserId,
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
    const [[existingWsMember], [existingCampMember]] = await Promise.all([
      tx
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, campaign.workspaceId),
            eq(workspaceMemberships.userId, existingUser.id),
            eq(workspaceMemberships.status, 'active'),
          ),
        )
        .limit(1),
      tx
        .select({
          id: campaignMemberships.id,
          status: campaignMemberships.status,
        })
        .from(campaignMemberships)
        .where(
          and(
            eq(campaignMemberships.campaignId, campaign.id),
            eq(campaignMemberships.userId, existingUser.id),
          ),
        )
        .limit(1),
    ]);

    if (existingWsMember || existingCampMember?.status === 'active') {
      throw new CampaignShareError('That user already has access to this project.', 409);
    }

    const membershipId = existingCampMember?.id ?? randomUUID();
    if (existingCampMember) {
      await tx
        .update(campaignMemberships)
        .set({
          role: input.role,
          status: 'active',
          invitedByUserId: input.invitedByUserId,
          joinedAt: now,
          updatedAt: now,
        })
        .where(eq(campaignMemberships.id, existingCampMember.id));
    } else {
      await tx.insert(campaignMemberships).values({
        id: membershipId,
        campaignId: campaign.id,
        workspaceId: campaign.workspaceId,
        userId: existingUser.id,
        role: input.role,
        status: 'active',
        invitedByUserId: input.invitedByUserId,
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const auditMembershipId = await resolveOwnerMembershipId(
      campaign.workspaceId,
      campaign.ownerMembershipId,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: campaign.workspaceId,
        campaignId: campaign.id,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.member_added',
        subjectType: 'campaign_membership',
        subjectId: membershipId,
        safeDiff: {
          invitedByUserId: input.invitedByUserId,
          userId: existingUser.id,
          role: input.role,
        },
        createdAt: now,
      });
    }

    const { memberCount, isShared } = await computeCampaignSharingMeta(
      campaign.id,
      campaign.workspaceId,
      campaign.workspaceKind === 'personal' ? 'personal' : 'shared',
      tx as MarcomDatabase,
    );

    return {
      addedDirectly: true as const,
      isShared,
      memberCount,
      member: {
        userId: existingUser.id,
        membershipId,
        displayName: existingUser.displayName,
        email: existingUser.email,
        role: input.role,
        joinedAt: now.toISOString(),
        isCurrentUser: false,
        isProjectCreator: false,
        source: 'campaign',
      },
    };
  });
}

export async function updateCampaignMemberRole(
  input: {
    campaignId: string;
    targetUserId: string;
    nextRole: WorkspaceRole;
    actorUserId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ userId: string; role: WorkspaceRole }> {
  const now = input.now ?? new Date();

  return database.transaction(async (tx) => {
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        workspaceId: campaigns.workspaceId,
        ownerMembershipId: campaigns.ownerMembershipId,
        workspaceKind: workspaces.kind,
      })
      .from(campaigns)
      .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
      .where(and(eq(campaigns.id, input.campaignId), ne(campaigns.status, 'archived')))
      .limit(1);

    if (!campaign) {
      throw new CampaignShareError('Project not found.', 404);
    }

    const [wsMember] = await tx
      .select({
        id: workspaceMemberships.id,
        role: workspaceMemberships.role,
      })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, campaign.workspaceId),
          eq(workspaceMemberships.userId, input.targetUserId),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .limit(1);

    const isCreator =
      Boolean(wsMember) &&
      (campaign.workspaceKind === 'personal' || wsMember!.id === campaign.ownerMembershipId);

    if (isCreator && input.nextRole !== 'owner') {
      throw new CampaignShareError('The project creator must remain an Owner.', 400);
    }

    const [campMember] = await tx
      .select({
        id: campaignMemberships.id,
        role: campaignMemberships.role,
        status: campaignMemberships.status,
      })
      .from(campaignMemberships)
      .where(
        and(
          eq(campaignMemberships.campaignId, campaign.id),
          eq(campaignMemberships.userId, input.targetUserId),
        ),
      )
      .limit(1);

    if (!campMember && !wsMember) {
      throw new CampaignShareError('Member not found on this project.', 404);
    }

    const previousRole = campMember?.status === 'active'
      ? campMember.role
      : wsMember?.role ?? 'viewer';

    let subjectId: string;
    if (campMember) {
      subjectId = campMember.id;
      await tx
        .update(campaignMemberships)
        .set({ role: input.nextRole, status: 'active', updatedAt: now })
        .where(eq(campaignMemberships.id, campMember.id));
    } else {
      subjectId = randomUUID();
      await tx.insert(campaignMemberships).values({
        id: subjectId,
        campaignId: campaign.id,
        workspaceId: campaign.workspaceId,
        userId: input.targetUserId,
        role: input.nextRole,
        status: 'active',
        invitedByUserId: input.actorUserId,
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const auditMembershipId = await resolveOwnerMembershipId(
      campaign.workspaceId,
      campaign.ownerMembershipId,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: campaign.workspaceId,
        campaignId: campaign.id,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.member_role_updated',
        subjectType: 'campaign_membership',
        subjectId,
        safeDiff: {
          actorUserId: input.actorUserId,
          targetUserId: input.targetUserId,
          previousRole,
          nextRole: input.nextRole,
        },
        createdAt: now,
      });
    }

    return { userId: input.targetUserId, role: input.nextRole };
  });
}

export async function removeCampaignMember(
  input: {
    campaignId: string;
    targetUserId: string;
    actorUserId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{ removedSelf: boolean; isShared: boolean; memberCount: number }> {
  const now = input.now ?? new Date();

  return database.transaction(async (tx) => {
    const [campaign] = await tx
      .select({
        id: campaigns.id,
        workspaceId: campaigns.workspaceId,
        ownerMembershipId: campaigns.ownerMembershipId,
        workspaceKind: workspaces.kind,
      })
      .from(campaigns)
      .innerJoin(workspaces, eq(workspaces.id, campaigns.workspaceId))
      .where(and(eq(campaigns.id, input.campaignId), ne(campaigns.status, 'archived')))
      .limit(1);

    if (!campaign) {
      throw new CampaignShareError('Project not found.', 404);
    }

    const [wsMember] = await tx
      .select({ id: workspaceMemberships.id })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, campaign.workspaceId),
          eq(workspaceMemberships.userId, input.targetUserId),
          eq(workspaceMemberships.status, 'active'),
        ),
      )
      .limit(1);

    const isCreator =
      Boolean(wsMember) &&
      (campaign.workspaceKind === 'personal' || wsMember!.id === campaign.ownerMembershipId);

    if (isCreator) {
      throw new CampaignShareError('The project creator cannot be removed from their own project.', 400);
    }

    const [campMember] = await tx
      .select({ id: campaignMemberships.id })
      .from(campaignMemberships)
      .where(
        and(
          eq(campaignMemberships.campaignId, campaign.id),
          eq(campaignMemberships.userId, input.targetUserId),
          eq(campaignMemberships.status, 'active'),
        ),
      )
      .limit(1);

    if (!campMember && !wsMember) {
      throw new CampaignShareError('Member not found on this project.', 404);
    }

    if (campMember) {
      await tx
        .update(campaignMemberships)
        .set({ status: 'removed', updatedAt: now })
        .where(eq(campaignMemberships.id, campMember.id));
    }

    // If this user only had access through a legacy Phase 2 shared workspace (not personal or pilot),
    // remove their membership from that legacy workspace as well so removal actually revokes access.
    if (
      wsMember &&
      campaign.workspaceKind === 'shared' &&
      campaign.workspaceId !== LOCAL_WORKSPACE_ID
    ) {
      await tx
        .update(workspaceMemberships)
        .set({ status: 'removed', updatedAt: now })
        .where(eq(workspaceMemberships.id, wsMember.id));
    }

    const auditMembershipId = await resolveOwnerMembershipId(
      campaign.workspaceId,
      campaign.ownerMembershipId,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: campaign.workspaceId,
        campaignId: campaign.id,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.member_removed',
        subjectType: 'campaign_membership',
        subjectId: campMember?.id ?? wsMember!.id,
        safeDiff: {
          actorUserId: input.actorUserId,
          removedUserId: input.targetUserId,
          removedSelf: input.targetUserId === input.actorUserId,
        },
        createdAt: now,
      });
    }

    const { memberCount, isShared } = await computeCampaignSharingMeta(
      campaign.id,
      campaign.workspaceId,
      campaign.workspaceKind === 'personal' ? 'personal' : 'shared',
      tx as MarcomDatabase,
    );

    return {
      removedSelf: input.targetUserId === input.actorUserId,
      isShared,
      memberCount,
    };
  });
}

export async function revokeCampaignInvitation(
  input: {
    campaignId: string;
    invitationId: string;
    actorUserId: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<boolean> {
  const now = input.now ?? new Date();
  return database.transaction(async (tx) => {
    const [updated] = await tx
      .update(campaignInvitations)
      .set({ revokedAt: now })
      .where(
        and(
          eq(campaignInvitations.id, input.invitationId),
          eq(campaignInvitations.campaignId, input.campaignId),
          isNull(campaignInvitations.revokedAt),
        ),
      )
      .returning({
        id: campaignInvitations.id,
        workspaceId: campaignInvitations.workspaceId,
      });

    if (!updated) return false;

    const [campaign] = await tx
      .select({ ownerMembershipId: campaigns.ownerMembershipId })
      .from(campaigns)
      .where(eq(campaigns.id, input.campaignId))
      .limit(1);

    const auditMembershipId = await resolveOwnerMembershipId(
      updated.workspaceId,
      campaign?.ownerMembershipId ?? null,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: updated.workspaceId,
        campaignId: input.campaignId,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.invitation_revoked',
        subjectType: 'campaign_invitation',
        subjectId: input.invitationId,
        safeDiff: { revokedByUserId: input.actorUserId },
        createdAt: now,
      });
    }

    return true;
  });
}

export async function previewCampaignInvitation(
  input: {
    token: string;
    authSecret: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<CampaignInvitationPreview | null> {
  const rawToken = input.token.trim();
  if (!rawToken || rawToken.length > 200) return null;

  const now = input.now ?? new Date();
  const tokenHash = hashInvitationToken(input.authSecret, rawToken);

  const [row] = await database
    .select({
      id: campaignInvitations.id,
      campaignId: campaigns.id,
      campaignTitle: campaigns.title,
      campaignStatus: campaigns.status,
      emailNormalized: campaignInvitations.emailNormalized,
      role: campaignInvitations.role,
      maxUses: campaignInvitations.maxUses,
      useCount: campaignInvitations.useCount,
      expiresAt: campaignInvitations.expiresAt,
      revokedAt: campaignInvitations.revokedAt,
      invitedByName: users.displayName,
    })
    .from(campaignInvitations)
    .innerJoin(campaigns, eq(campaigns.id, campaignInvitations.campaignId))
    .innerJoin(users, eq(users.id, campaignInvitations.invitedByUserId))
    .where(eq(campaignInvitations.tokenHash, tokenHash))
    .limit(1);

  if (!row) return null;

  if (row.campaignStatus === 'archived') {
    return { valid: false, kind: 'campaign', reason: 'This project is no longer active.' };
  }
  if (row.revokedAt) {
    return { valid: false, kind: 'campaign', reason: 'This invitation has been revoked.' };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { valid: false, kind: 'campaign', reason: 'This invitation link has expired.' };
  }
  if (row.useCount >= row.maxUses) {
    return { valid: false, kind: 'campaign', reason: 'This invitation link has reached its maximum uses.' };
  }

  return {
    valid: true,
    kind: 'campaign',
    campaignId: row.campaignId,
    campaignName: row.campaignTitle,
    workspaceName: row.campaignTitle,
    role: normalizeWorkspaceRole(row.role),
    invitedByName: row.invitedByName,
    restrictedEmail: row.emailNormalized ? maskEmailHint(row.emailNormalized) : null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

export async function acceptCampaignInvitation(
  input: {
    token: string;
    userId: string;
    authSecret: string;
    now?: Date;
  },
  database: MarcomDatabase = getDatabase(),
): Promise<{
  campaignId: string;
  campaignName: string;
  role: WorkspaceRole;
} | null> {
  const rawToken = input.token.trim();
  if (!rawToken || rawToken.length > 200) return null;

  const now = input.now ?? new Date();
  const tokenHash = hashInvitationToken(input.authSecret, rawToken);

  return database.transaction(async (tx) => {
    const [invite] = await tx
      .select({
        id: campaignInvitations.id,
        campaignId: campaignInvitations.campaignId,
        workspaceId: campaignInvitations.workspaceId,
        invitedByUserId: campaignInvitations.invitedByUserId,
        emailNormalized: campaignInvitations.emailNormalized,
        role: campaignInvitations.role,
        maxUses: campaignInvitations.maxUses,
        useCount: campaignInvitations.useCount,
        expiresAt: campaignInvitations.expiresAt,
        revokedAt: campaignInvitations.revokedAt,
        campaignTitle: campaigns.title,
        campaignStatus: campaigns.status,
        ownerMembershipId: campaigns.ownerMembershipId,
      })
      .from(campaignInvitations)
      .innerJoin(campaigns, eq(campaigns.id, campaignInvitations.campaignId))
      .where(eq(campaignInvitations.tokenHash, tokenHash))
      .limit(1);

    if (!invite) return null;

    if (invite.campaignStatus === 'archived') {
      throw new CampaignShareError('This project is no longer active.', 410);
    }
    if (invite.revokedAt) {
      throw new CampaignShareError('This invitation has been revoked.', 410);
    }
    if (invite.expiresAt.getTime() <= now.getTime()) {
      throw new CampaignShareError('This invitation link has expired.', 410);
    }
    if (invite.useCount >= invite.maxUses) {
      throw new CampaignShareError('This invitation link has reached its maximum uses.', 410);
    }

    const [user] = await tx
      .select({ id: users.id, emailNormalized: users.emailNormalized, status: users.status })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1);

    if (!user || user.status !== 'active') {
      throw new CampaignShareError('Your account is not active.', 403);
    }

    if (invite.emailNormalized && user.emailNormalized !== invite.emailNormalized) {
      throw new CampaignShareError(
        `This invitation is restricted to ${maskEmailHint(invite.emailNormalized)}. Please sign in with that email.`,
        403,
      );
    }

    const role = normalizeWorkspaceRole(invite.role);

    // Check if user is already the owning workspace owner or already a campaign member
    const [[existingWsMember], [existingCampMember]] = await Promise.all([
      tx
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, invite.workspaceId),
            eq(workspaceMemberships.userId, input.userId),
            eq(workspaceMemberships.status, 'active'),
          ),
        )
        .limit(1),
      tx
        .select({
          id: campaignMemberships.id,
          status: campaignMemberships.status,
          role: campaignMemberships.role,
        })
        .from(campaignMemberships)
        .where(
          and(
            eq(campaignMemberships.campaignId, invite.campaignId),
            eq(campaignMemberships.userId, input.userId),
          ),
        )
        .limit(1),
    ]);

    let membershipId: string;
    if (existingWsMember) {
      membershipId = existingWsMember.id;
    } else if (existingCampMember) {
      membershipId = existingCampMember.id;
      if (existingCampMember.status !== 'active') {
        await tx
          .update(campaignMemberships)
          .set({
            role,
            status: 'active',
            invitedByUserId: invite.invitedByUserId,
            joinedAt: now,
            updatedAt: now,
          })
          .where(eq(campaignMemberships.id, existingCampMember.id));
      }
    } else {
      membershipId = randomUUID();
      await tx.insert(campaignMemberships).values({
        id: membershipId,
        campaignId: invite.campaignId,
        workspaceId: invite.workspaceId,
        userId: input.userId,
        role,
        status: 'active',
        invitedByUserId: invite.invitedByUserId,
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    // Only increment use count when actually granting access to a new/reactivated member
    if (!existingWsMember && existingCampMember?.status !== 'active') {
      await tx
        .update(campaignInvitations)
        .set({ useCount: invite.useCount + 1 })
        .where(eq(campaignInvitations.id, invite.id));
    }

    const auditMembershipId = await resolveOwnerMembershipId(
      invite.workspaceId,
      invite.ownerMembershipId,
      tx as MarcomDatabase,
    );
    if (auditMembershipId) {
      await tx.insert(auditEvents).values({
        id: randomUUID(),
        workspaceId: invite.workspaceId,
        campaignId: invite.campaignId,
        actorType: 'membership',
        actorMembershipId: auditMembershipId,
        action: 'campaign.invitation_accepted',
        subjectType: 'campaign_invitation',
        subjectId: invite.id,
        safeDiff: { joinedUserId: input.userId, role },
        createdAt: now,
      });
    }

    return {
      campaignId: invite.campaignId,
      campaignName: invite.campaignTitle,
      role: existingWsMember ? 'owner' : role,
    };
  });
}
