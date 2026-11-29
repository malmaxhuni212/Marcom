import type { ActorContext, WorkspaceRole } from '@/db/local-actor';

export type WorkspacePermission =
  | 'workspace:read'
  | 'campaign:write'
  | 'campaign:delete'
  | 'research:write'
  | 'research:delete'
  | 'personalization:write'
  | 'notion:sync'
  | 'notion:manage'
  | 'workspace:manage_members'
  | 'workspace:manage_settings';

const ROLE_PERMISSIONS: Record<WorkspaceRole, ReadonlySet<WorkspacePermission>> = {
  owner: new Set<WorkspacePermission>([
    'workspace:read',
    'campaign:write',
    'campaign:delete',
    'research:write',
    'research:delete',
    'personalization:write',
    'notion:sync',
    'notion:manage',
    'workspace:manage_members',
    'workspace:manage_settings',
  ]),
  editor: new Set<WorkspacePermission>([
    'workspace:read',
    'campaign:write',
    'research:write',
    'research:delete',
    'personalization:write',
    'notion:sync',
  ]),
  viewer: new Set<WorkspacePermission>(['workspace:read']),
};

export function normalizeWorkspaceRole(role: string | null | undefined): WorkspaceRole {
  if (role === 'owner' || role === 'editor' || role === 'viewer') return role;
  // Backward-compatible fallback for any legacy admin/unspecified rows
  if (role === 'admin') return 'owner';
  return 'owner';
}

export function hasRolePermission(
  role: WorkspaceRole | string | null | undefined,
  permission: WorkspacePermission,
): boolean {
  const normalized = normalizeWorkspaceRole(role);
  return ROLE_PERMISSIONS[normalized].has(permission);
}

export function hasActorPermission(
  actor: ActorContext,
  permission: WorkspacePermission,
): boolean {
  // Personal workspaces are always owned by their creator
  if (actor.workspaceKind === 'personal') {
    return true;
  }
  return hasRolePermission(actor.role ?? 'owner', permission);
}

export function permissionDeniedDetail(permission: WorkspacePermission): string {
  switch (permission) {
    case 'campaign:delete':
      return 'Only a project owner can delete or archive campaigns.';
    case 'workspace:manage_members':
      return 'Only a project owner can manage members and invitations.';
    case 'workspace:manage_settings':
      return 'Only a project owner can modify or delete this workspace.';
    case 'notion:manage':
      return 'Only an owner can connect or disconnect Notion.';
    default:
      return 'Your role on this project does not have permission to perform this action.';
  }
}

export interface WorkspaceCapabilities {
  canRead: boolean;
  canEdit: boolean;
  canDeleteCampaign: boolean;
  canSyncNotion: boolean;
  canManageNotion: boolean;
  canManageMembers: boolean;
  canManageWorkspace: boolean;
}

export function capabilitiesForRole(
  role: WorkspaceRole | null | undefined,
  workspaceKind?: 'personal' | 'shared' | null,
): WorkspaceCapabilities {
  const effectiveRole: WorkspaceRole =
    workspaceKind === 'personal' ? 'owner' : normalizeWorkspaceRole(role);
  return {
    canRead: hasRolePermission(effectiveRole, 'workspace:read'),
    canEdit: hasRolePermission(effectiveRole, 'campaign:write'),
    canDeleteCampaign: hasRolePermission(effectiveRole, 'campaign:delete'),
    canSyncNotion: hasRolePermission(effectiveRole, 'notion:sync'),
    canManageNotion: hasRolePermission(effectiveRole, 'notion:manage'),
    canManageMembers: hasRolePermission(effectiveRole, 'workspace:manage_members'),
    canManageWorkspace: hasRolePermission(effectiveRole, 'workspace:manage_settings'),
  };
}
