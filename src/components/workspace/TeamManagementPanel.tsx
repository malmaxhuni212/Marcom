'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import type { WorkspaceInvitationItem, WorkspaceMemberItem } from '@/auth/workspaces';
import type { WorkspaceRole } from '@/db/local-actor';
import { useWorkspace } from './WorkspaceContext';
import { Icon, btnPrimary, btnSecondary, card } from './ui';

const ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer',
};

const ROLE_DESCRIPTIONS: Record<WorkspaceRole, string> = {
  owner: 'Full control: manage team, invites, Notion setup, and delete campaigns.',
  editor: 'Create/edit campaigns, run research & outreach, and sync to Notion.',
  viewer: 'Read-only access across campaigns, prospects, and outreach drafts.',
};

export default function TeamManagementPanel() {
  const {
    workspaceId,
    workspaceName,
    workspaceKind,
    userRole,
    capabilities,
    refreshWorkspaces,
    switchWorkspace,
    workspaces,
  } = useWorkspace();

  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [invitations, setInvitations] = useState<WorkspaceInvitationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add member by email
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<WorkspaceRole>('editor');
  const [addingMember, setAddingMember] = useState(false);

  // Generate shareable link
  const [linkRole, setLinkRole] = useState<WorkspaceRole>('editor');
  const [linkMaxUses, setLinkMaxUses] = useState<number>(1);
  const [creatingLink, setCreatingLink] = useState(false);
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  // Rename / archive workspace
  const [renameValue, setRenameValue] = useState(workspaceName ?? '');
  const [renaming, setRenaming] = useState(false);
  const [archiving, setArchiving] = useState(false);

  useEffect(() => {
    setRenameValue(workspaceName ?? '');
  }, [workspaceName]);

  const loadTeam = useCallback(async () => {
    if (!workspaceId || workspaceKind !== 'shared') {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await authenticatedFetch('/api/v1/workspaces/members', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not load team members.');
      setMembers(Array.isArray(data.members) ? data.members : []);
      setInvitations(Array.isArray(data.invitations) ? data.invitations : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load workspace team.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, workspaceKind]);

  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  if (workspaceKind !== 'shared') {
    return null;
  }

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // Fallback: leave text selectable
    }
  };

  const handleAddByEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || addingMember) return;
    setAddingMember(true);
    setError(null);
    setNotice(null);
    setGeneratedUrl(null);
    try {
      const res = await authenticatedFetch('/api/v1/workspaces/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not add member.');
      setInviteEmail('');
      if (data.addedDirectly) {
        setNotice(`Added ${data.member.displayName} (${data.member.email}) as ${ROLE_LABELS[inviteRole]}.`);
      } else if (data.inviteUrl) {
        setGeneratedUrl(data.inviteUrl);
        setNotice('No existing MARCOM account matched that email — generated an email-locked invite link below to share on Slack.');
      }
      await loadTeam();
      await refreshWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add member.');
    } finally {
      setAddingMember(false);
    }
  };

  const handleCreateInviteLink = async (e: FormEvent) => {
    e.preventDefault();
    if (creatingLink) return;
    setCreatingLink(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch('/api/v1/workspaces/invitations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: linkRole, maxUses: linkMaxUses, expiresInDays: 7 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not create invite link.');
      setGeneratedUrl(data.inviteUrl ?? null);
      setNotice(`Invite link created for role ${ROLE_LABELS[linkRole]} (expires in 7 days). Copy and paste it in Slack.`);
      await loadTeam();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not generate invite link.');
    } finally {
      setCreatingLink(false);
    }
  };

  const handleRoleChange = async (membershipId: string, nextRole: WorkspaceRole) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/v1/workspaces/members/${membershipId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: nextRole }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not update member role.');
      setNotice(`Role updated to ${ROLE_LABELS[nextRole]}.`);
      await loadTeam();
      await refreshWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update role.');
    }
  };

  const handleRemoveMember = async (member: WorkspaceMemberItem) => {
    const label = member.isCurrentUser ? 'leave this shared workspace' : `remove ${member.displayName} from this workspace`;
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/v1/workspaces/members/${member.membershipId}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not remove member.');
      if (data.removedSelf && data.fallbackWorkspaceId) {
        await switchWorkspace(data.fallbackWorkspaceId);
        return;
      }
      setNotice(`Removed ${member.displayName} and revoked their sessions in this workspace.`);
      await loadTeam();
      await refreshWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove member.');
    }
  };

  const handleRevokeInvite = async (invitationId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/v1/workspaces/invitations/${invitationId}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || data.error || 'Could not revoke invite.');
      }
      setNotice('Invitation link revoked.');
      await loadTeam();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke invitation.');
    }
  };

  const handleRenameWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    if (!workspaceId || !renameValue.trim() || renaming) return;
    setRenaming(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/v1/workspaces/${workspaceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: renameValue.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not rename workspace.');
      setNotice(`Workspace renamed to "${data.name}".`);
      await refreshWorkspaces();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rename workspace.');
    } finally {
      setRenaming(false);
    }
  };

  const handleArchiveWorkspace = async () => {
    if (!workspaceId || archiving) return;
    if (!window.confirm(`Archive shared workspace "${workspaceName}"? All members will lose access to it.`)) {
      return;
    }
    setArchiving(true);
    setError(null);
    try {
      const res = await authenticatedFetch(`/api/v1/workspaces/${workspaceId}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not archive workspace.');
      const fallback = data.fallbackWorkspaceId || workspaces.find((w) => w.id !== workspaceId)?.id;
      if (fallback) {
        await switchWorkspace(fallback);
      } else {
        await refreshWorkspaces();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not archive workspace.');
    } finally {
      setArchiving(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <section className={`${card} flex flex-col gap-4 p-6`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">
                Shared Workspace Team &amp; Access
              </h2>
              <span className="rounded-md border border-[#3B3577] bg-[#26224A] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#CFC8FF]">
                {userRole ? ROLE_LABELS[userRole] : 'Member'}
              </span>
            </div>
            <p className="m-0 mt-1 text-sm text-[#A7ADB8]">
              {workspaceName} · {members.length} active {members.length === 1 ? 'member' : 'members'}
            </p>
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-200">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-xl border border-[#2E6B75] bg-[#12313A] px-4 py-3 text-xs text-[#9BE6EE]">
            {notice}
          </div>
        )}

        {generatedUrl && (
          <div className="flex flex-col gap-2 rounded-xl border border-[#2E6B75] bg-[#0E1418] p-4">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#5ED3DF]">
              Shareable Invite Link (paste in Slack)
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                readOnly
                value={generatedUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="min-w-0 flex-1 rounded-lg border border-[#2A2F39] bg-[#12151A] px-3 py-2 text-xs text-[#F1F2F4] outline-none"
              />
              <button
                type="button"
                onClick={() => void copyLink(generatedUrl)}
                className={`${btnPrimary} !h-9 !px-3.5 text-xs`}
              >
                <Icon name={copiedUrl ? 'check' : 'copy'} size={13} />
                {copiedUrl ? 'Copied!' : 'Copy link'}
              </button>
            </div>
          </div>
        )}

        {/* Members List */}
        <div className="flex flex-col divide-y divide-[#22262E] rounded-xl border border-[#22262E] bg-[#0E1014]">
          {loading ? (
            <div className="p-4 text-xs text-[#8A909C]">Loading members…</div>
          ) : members.length === 0 ? (
            <div className="p-4 text-xs text-[#8A909C]">No members found.</div>
          ) : (
            members.map((member) => (
              <div
                key={member.membershipId}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-[#F1F2F4]">
                      {member.displayName}
                    </span>
                    {member.isCurrentUser && (
                      <span className="rounded bg-[#1F232B] px-1.5 py-0.5 text-[10px] font-semibold text-[#9BA1AE]">
                        You
                      </span>
                    )}
                  </div>
                  <p className="m-0 text-xs text-[#8A909C]">{member.email}</p>
                </div>

                <div className="flex items-center gap-2">
                  {capabilities.canManageMembers ? (
                    <select
                      aria-label={`Role for ${member.displayName}`}
                      value={member.role}
                      onChange={(e) =>
                        void handleRoleChange(member.membershipId, e.target.value as WorkspaceRole)
                      }
                      className="h-8 rounded-lg border border-[#2A2F39] bg-[#171A20] px-2.5 text-xs font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                    >
                      <option value="owner">Owner</option>
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  ) : (
                    <span className="rounded-lg border border-[#2A2F39] bg-[#171A20] px-2.5 py-1 text-xs font-semibold text-[#C9CDD4]">
                      {ROLE_LABELS[member.role]}
                    </span>
                  )}

                  {(capabilities.canManageMembers || member.isCurrentUser) && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveMember(member)}
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 text-xs font-semibold text-red-300 transition hover:bg-red-500/20"
                    >
                      {member.isCurrentUser ? 'Leave' : 'Remove'}
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Role Legend */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(['owner', 'editor', 'viewer'] as WorkspaceRole[]).map((r) => (
            <div key={r} className="rounded-xl border border-[#22262E] bg-[#0E1014] p-3">
              <div className="text-xs font-semibold text-[#F1F2F4]">{ROLE_LABELS[r]}</div>
              <p className="m-0 mt-1 text-[11px] leading-relaxed text-[#8A909C]">
                {ROLE_DESCRIPTIONS[r]}
              </p>
            </div>
          ))}
        </div>

        {/* Owner Invite Controls */}
        {capabilities.canManageMembers && (
          <div className="mt-2 grid grid-cols-1 gap-4 border-t border-[#22262E] pt-5 md:grid-cols-2">
            {/* Direct Add by Email */}
            <form onSubmit={handleAddByEmail} className="flex flex-col gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] p-4">
              <div>
                <h3 className="m-0 text-sm font-semibold text-[#F1F2F4]">Add member by email</h3>
                <p className="m-0 mt-0.5 text-xs text-[#8A909C]">
                  Adds existing MARCOM users instantly, or generates an email-locked invite link.
                </p>
              </div>
              <input
                type="email"
                required
                placeholder="colleague@company.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                className="h-9 rounded-lg border border-[#2A2F39] bg-[#151820] px-3 text-xs text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
              />
              <div className="flex items-center gap-2">
                <select
                  aria-label="Member role"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as WorkspaceRole)}
                  className="h-9 flex-1 rounded-lg border border-[#2A2F39] bg-[#151820] px-2.5 text-xs font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                >
                  <option value="editor">Editor</option>
                  <option value="viewer">Viewer</option>
                  <option value="owner">Owner</option>
                </select>
                <button
                  type="submit"
                  disabled={addingMember}
                  className={`${btnPrimary} !h-9 !px-3.5 text-xs`}
                >
                  {addingMember ? 'Adding…' : 'Add member'}
                </button>
              </div>
            </form>

            {/* Generate Shareable Slack Invite Link */}
            <form onSubmit={handleCreateInviteLink} className="flex flex-col gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] p-4">
              <div>
                <h3 className="m-0 text-sm font-semibold text-[#F1F2F4]">Generate Slack invite link</h3>
                <p className="m-0 mt-0.5 text-xs text-[#8A909C]">
                  Create a 7-day link anyone on your team can click to join with a preset role.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="Invite link role"
                  value={linkRole}
                  onChange={(e) => setLinkRole(e.target.value as WorkspaceRole)}
                  className="h-9 flex-1 rounded-lg border border-[#2A2F39] bg-[#151820] px-2.5 text-xs font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                >
                  <option value="editor">Editor link</option>
                  <option value="viewer">Viewer link</option>
                  <option value="owner">Owner link</option>
                </select>
                <select
                  aria-label="Max uses"
                  value={linkMaxUses}
                  onChange={(e) => setLinkMaxUses(Number(e.target.value))}
                  className="h-9 rounded-lg border border-[#2A2F39] bg-[#151820] px-2.5 text-xs text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                >
                  <option value={1}>1 use</option>
                  <option value={5}>5 uses</option>
                  <option value={10}>10 uses</option>
                </select>
              </div>
              <button
                type="submit"
                disabled={creatingLink}
                className={`${btnSecondary} !h-9 w-full text-xs`}
              >
                <Icon name="plus" size={13} />
                {creatingLink ? 'Generating…' : 'Create invite link'}
              </button>
            </form>
          </div>
        )}

        {/* Active Pending Invitations (Owner only) */}
        {capabilities.canManageMembers && invitations.length > 0 && (
          <div className="flex flex-col gap-2 pt-2">
            <h3 className="m-0 text-xs font-semibold uppercase tracking-wider text-[#8A909C]">
              Active Invite Links ({invitations.length})
            </h3>
            <div className="flex flex-col divide-y divide-[#22262E] rounded-xl border border-[#22262E] bg-[#0E1014]">
              {invitations.map((inv) => (
                <div
                  key={inv.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2 text-[#C9CDD4]">
                    <span className="rounded bg-[#1F232B] px-2 py-0.5 font-semibold text-[#5ED3DF]">
                      {ROLE_LABELS[inv.role]}
                    </span>
                    <span>{inv.email ? `Locked to ${inv.email}` : 'Open team link'}</span>
                    <span className="text-[#8A909C]">
                      · {inv.useCount}/{inv.maxUses} used · expires{' '}
                      {new Date(inv.expiresAt).toLocaleDateString()}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRevokeInvite(inv.id)}
                    className="rounded-lg border border-red-500/30 px-2.5 py-1 text-[11px] font-semibold text-red-300 hover:bg-red-500/15"
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Shared Workspace Rename & Archive (Owner only) */}
      {capabilities.canManageWorkspace && (
        <section className={`${card} flex flex-col gap-4 p-6`}>
          <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">Shared Workspace Settings</h2>
          <form onSubmit={handleRenameWorkspace} className="flex flex-wrap items-center gap-2.5">
            <input
              type="text"
              minLength={2}
              maxLength={120}
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="h-10 min-w-[220px] flex-1 rounded-xl border border-[#2A2F39] bg-[#0E1014] px-3.5 text-sm text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
            />
            <button
              type="submit"
              disabled={renaming || !renameValue.trim() || renameValue.trim() === workspaceName}
              className={`${btnSecondary} !h-10 !px-4 text-xs`}
            >
              {renaming ? 'Saving…' : 'Rename workspace'}
            </button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#22262E] pt-4">
            <div>
              <p className="m-0 text-sm font-semibold text-[#F28B82]">Archive shared workspace</p>
              <p className="m-0 text-xs text-[#8A909C]">
                Revokes all invite links and switches you back to your Personal Workspace.
              </p>
            </div>
            <button
              type="button"
              disabled={archiving}
              onClick={() => void handleArchiveWorkspace()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-red-500/40 bg-red-600/15 px-3.5 text-xs font-semibold text-red-300 hover:bg-red-600/25"
            >
              {archiving ? 'Archiving…' : 'Archive workspace'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
