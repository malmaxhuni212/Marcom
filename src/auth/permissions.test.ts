import assert from 'node:assert/strict';
import test from 'node:test';
import {
  capabilitiesForRole,
  hasActorPermission,
  hasRolePermission,
  normalizeWorkspaceRole,
  permissionDeniedDetail,
  type WorkspacePermission,
} from './permissions';
import {
  generateRawInvitationToken,
  hashInvitationToken,
  maskEmailHint,
} from './workspaces';
import { resolveCreateCampaignActor } from './campaign-sharing';
import { LOCAL_MEMBERSHIP_ID, LOCAL_USER_ID, LOCAL_WORKSPACE_ID } from '@/db/local-actor';

const TEST_SECRET = 'test-auth-secret-with-at-least-32-bytes';

test('RBAC role matrix enforces owner, editor, and viewer boundaries strictly', () => {
  const allPermissions: WorkspacePermission[] = [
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
  ];

  // Owner has every permission
  for (const perm of allPermissions) {
    assert.equal(hasRolePermission('owner', perm), true, `owner should have ${perm}`);
  }

  // Editor can run day-to-day campaign operations, but cannot delete campaigns or manage team/workspace/Notion OAuth
  assert.equal(hasRolePermission('editor', 'workspace:read'), true);
  assert.equal(hasRolePermission('editor', 'campaign:write'), true);
  assert.equal(hasRolePermission('editor', 'research:write'), true);
  assert.equal(hasRolePermission('editor', 'research:delete'), true);
  assert.equal(hasRolePermission('editor', 'personalization:write'), true);
  assert.equal(hasRolePermission('editor', 'notion:sync'), true);
  assert.equal(hasRolePermission('editor', 'campaign:delete'), false);
  assert.equal(hasRolePermission('editor', 'notion:manage'), false);
  assert.equal(hasRolePermission('editor', 'workspace:manage_members'), false);
  assert.equal(hasRolePermission('editor', 'workspace:manage_settings'), false);

  // Viewer is strictly read-only
  assert.equal(hasRolePermission('viewer', 'workspace:read'), true);
  for (const perm of allPermissions.filter((p) => p !== 'workspace:read')) {
    assert.equal(hasRolePermission('viewer', perm), false, `viewer must not have ${perm}`);
  }
});

test('Personal workspace actors always retain full owner capabilities while shared workspace actors follow role', () => {
  const personalActor = {
    workspaceId: '10000000-0000-4000-8000-000000000010',
    userId: '10000000-0000-4000-8000-000000000011',
    membershipId: '10000000-0000-4000-8000-000000000012',
    workspaceKind: 'personal' as const,
    role: 'viewer' as const,
  };
  assert.equal(hasActorPermission(personalActor, 'campaign:delete'), true);

  const sharedEditor = {
    ...personalActor,
    workspaceKind: 'shared' as const,
    role: 'editor' as const,
  };
  assert.equal(hasActorPermission(sharedEditor, 'campaign:write'), true);
  assert.equal(hasActorPermission(sharedEditor, 'campaign:delete'), false);

  const sharedViewerCaps = capabilitiesForRole('viewer', 'shared');
  assert.equal(sharedViewerCaps.canRead, true);
  assert.equal(sharedViewerCaps.canEdit, false);
  assert.equal(sharedViewerCaps.canDeleteCampaign, false);
  assert.equal(sharedViewerCaps.canManageMembers, false);

  assert.equal(normalizeWorkspaceRole('admin'), 'owner');
  assert.match(permissionDeniedDetail('campaign:delete'), /owner/i);
});

test('Workspace invitation tokens hash deterministically with domain separation and mask email hints', () => {
  const token = generateRawInvitationToken();
  assert.ok(token.length >= 24);
  const hashA = hashInvitationToken(TEST_SECRET, token);
  const hashB = hashInvitationToken(TEST_SECRET, token);
  assert.equal(hashA, hashB);
  assert.match(hashA, /^[a-f0-9]{64}$/);
  assert.notEqual(hashA, hashInvitationToken(TEST_SECRET, `${token}-other`));
  assert.equal(maskEmailHint('alex.morgan@company.com'), 'al***@company.com');
});

test('Legacy Shared Team Pilot actor (LOCAL_WORKSPACE_ID) stays untouched when creating projects', async () => {
  const pilotActor = {
    workspaceId: LOCAL_WORKSPACE_ID,
    userId: LOCAL_USER_ID,
    membershipId: LOCAL_MEMBERSHIP_ID,
    role: 'owner' as const,
    workspaceKind: 'shared' as const,
    workspaceName: 'MARCOM Shared Pilot',
  };

  // resolveCreateCampaignActor returns pilotActor directly without touching DB or rerouting workspaceId
  const resolved = await resolveCreateCampaignActor(pilotActor, {} as never);
  assert.equal(resolved.workspaceId, LOCAL_WORKSPACE_ID);
  assert.equal(resolved.membershipId, LOCAL_MEMBERSHIP_ID);
  assert.equal(resolved.role, 'owner');
  assert.equal(hasActorPermission(resolved, 'campaign:write'), true);
  assert.equal(hasActorPermission(resolved, 'campaign:delete'), true);
  assert.equal(hasActorPermission(resolved, 'workspace:manage_members'), true);
});
