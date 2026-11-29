'use client';

import { FormEvent, useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import type { CampaignInvitationItem, CampaignMemberItem } from '@/auth/campaign-sharing';
import type { WorkspaceRole } from '@/db/local-actor';
import { useWorkspace } from './WorkspaceContext';
import { Icon, btnPrimary, btnSecondary, card } from './ui';

const ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer',
};

const ROLE_DESCRIPTIONS: Record<WorkspaceRole, string> = {
  owner: 'Full control: share project, manage members, invites, and delete this campaign.',
  editor: 'Edit campaign configuration, run research & outreach, and sync to Notion.',
  viewer: 'Read-only access to prospects, evidence, and outreach drafts on this project.',
};

export default function TeamManagementPanel() {
  const {
    activeProject,
    activeProjectRole,
    isGuest,
    refreshProjects,
    setActiveId,
  } = useWorkspace();

  const [members, setMembers] = useState<CampaignMemberItem[]>([]);
  const [invitations, setInvitations] = useState<CampaignInvitationItem[]>([]);
  const [isShared, setIsShared] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<WorkspaceRole>('editor');
  const [addingMember, setAddingMember] = useState(false);

  const [linkRole, setLinkRole] = useState<WorkspaceRole>('editor');
  const [linkMaxUses, setLinkMaxUses] = useState<number>(5);
  const [creatingLink, setCreatingLink] = useState(false);
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const projectId = activeProject?.id ?? null;

  const loadAccess = useCallback(async () => {
    if (!projectId || isGuest) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/members`,
        { cache: 'no-store' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not load project access.');
      setMembers(Array.isArray(data.members) ? data.members : []);
      setInvitations(Array.isArray(data.invitations) ? data.invitations : []);
      setIsShared(Boolean(data.isShared));
      setCanManage(Boolean(data.canManage));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load project access.');
    } finally {
      setLoading(false);
    }
  }, [projectId, isGuest]);

  useEffect(() => {
    setGeneratedUrl(null);
    setNotice(null);
    void loadAccess();
  }, [loadAccess]);

  if (isGuest || !activeProject) {
    return null;
  }

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
      return true;
    } catch {
      return false;
    }
  };

  const handleAddByEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId || !inviteEmail.trim() || addingMember) return;
    setAddingMember(true);
    setError(null);
    setNotice(null);
    setGeneratedUrl(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not add member.');
      setInviteEmail('');
      if (data.addedDirectly) {
        setNotice(
          `Added ${data.member.displayName} (${data.member.email}) as ${ROLE_LABELS[inviteRole]}. This project is now Shared.`,
        );
        await refreshProjects();
      } else if (data.inviteUrl) {
        setGeneratedUrl(data.inviteUrl);
        const copied = await copyLink(data.inviteUrl);
        setNotice(
          copied
            ? 'No existing MARCOM account matched that email — copied an email-locked invite link to your clipboard.'
            : 'No existing MARCOM account matched that email — share the email-locked invite link below.',
        );
      }
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add member.');
    } finally {
      setAddingMember(false);
    }
  };

  const handleCreateInviteLink = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId || creatingLink) return;
    setCreatingLink(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/invitations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: linkRole, maxUses: linkMaxUses, expiresInDays: 7 }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not create invite link.');
      const url = data.inviteUrl ?? null;
      setGeneratedUrl(url);
      if (url) {
        const copied = await copyLink(url);
        setNotice(
          copied
            ? `${ROLE_LABELS[linkRole]} invite link copied to clipboard (expires in 7 days).`
            : `${ROLE_LABELS[linkRole]} invite link created (expires in 7 days).`,
        );
      }
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not generate invite link.');
    } finally {
      setCreatingLink(false);
    }
  };

  const handleRoleChange = async (userId: string, nextRole: WorkspaceRole) => {
    if (!projectId) return;
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: nextRole }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not update role.');
      setNotice(`Role updated to ${ROLE_LABELS[nextRole]}.`);
      await loadAccess();
      await refreshProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update role.');
    }
  };

  const handleRemoveMember = async (member: CampaignMemberItem) => {
    if (!projectId) return;
    const label = member.isCurrentUser
      ? `leave "${activeProject.name}"`
      : `remove ${member.displayName} from "${activeProject.name}"`;
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(member.userId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not remove member.');
      const list = await refreshProjects();
      if (data.removedSelf && list.length > 0) {
        setActiveId(list[0]!.id);
        return;
      }
      setNotice(
        data.isShared
          ? `Removed ${member.displayName} from this project.`
          : `Removed ${member.displayName}. This project is now Personal again.`,
      );
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove member.');
    }
  };

  const handleRevokeInvite = async (invitationId: string) => {
    if (!projectId) return;
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/invitations/${encodeURIComponent(invitationId)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || data.error || 'Could not revoke invite.');
      }
      setNotice('Invitation link revoked.');
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke invitation.');
    }
  };

  return (
    <section className={`${card} flex flex-col gap-4 p-6`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">
              Project Sharing &amp; Access
            </h2>
            <span
              className={`rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                isShared
                  ? 'border border-[#3B3577] bg-[#26224A] text-[#CFC8FF]'
                  : 'border border-[#2E6B75] bg-[#12313A] text-[#9BE6EE]'
              }`}
            >
              {isShared ? `Shared · ${members.length} members` : 'Personal'}
            </span>
            <span className="rounded-md border border-[#2A2F39] bg-[#171A20] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#C9CDD4]">
              {ROLE_LABELS[activeProjectRole]}
            </span>
          </div>
          <p className="m-0 mt-1 text-sm text-[#A7ADB8]">
            {isShared
              ? `Collaborators on "${activeProject.name}" share only this project — your other personal projects stay private.`
              : `Invite teammates to "${activeProject.name}" anytime. It automatically becomes Shared once someone joins.`}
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
          <div className="p-4 text-xs text-[#8A909C]">Only you have access to this project.</div>
        ) : (
          members.map((member) => (
            <div
              key={member.userId}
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
                {canManage && !member.isProjectCreator ? (
                  <select
                    aria-label={`Role for ${member.displayName}`}
                    value={member.role}
                    onChange={(e) =>
                      void handleRoleChange(member.userId, e.target.value as WorkspaceRole)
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

                {!member.isProjectCreator && (canManage || member.isCurrentUser) && (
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
      {canManage && (
        <div className="mt-2 grid grid-cols-1 gap-4 border-t border-[#22262E] pt-5 md:grid-cols-2">
          <form onSubmit={handleAddByEmail} className="flex flex-col gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] p-4">
            <div>
              <h3 className="m-0 text-sm font-semibold text-[#F1F2F4]">Add collaborator by email</h3>
              <p className="m-0 mt-0.5 text-xs text-[#8A909C]">
                Adds existing MARCOM users instantly, or copies an email-locked invite link.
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
                {addingMember ? 'Adding…' : 'Invite'}
              </button>
            </div>
          </form>

          <form onSubmit={handleCreateInviteLink} className="flex flex-col gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] p-4">
            <div>
              <h3 className="m-0 text-sm font-semibold text-[#F1F2F4]">Copy invite link</h3>
              <p className="m-0 mt-0.5 text-xs text-[#8A909C]">
                Creates a 7-day link for this project and copies it straight to your clipboard.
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
              <Icon name="link" size={13} />
              {creatingLink ? 'Creating…' : 'Create & copy invite link'}
            </button>
          </form>
        </div>
      )}

      {/* Active Pending Invitations */}
      {canManage && invitations.length > 0 && (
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
                  <span>{inv.email ? `Locked to ${inv.email}` : 'Open project link'}</span>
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
  );
}
