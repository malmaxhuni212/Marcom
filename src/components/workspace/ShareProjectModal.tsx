'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import type { CampaignInvitationItem, CampaignMemberItem } from '@/auth/campaign-sharing';
import type { WorkspaceRole } from '@/db/local-actor';
import type { Project } from '@/types';
import { useWorkspace } from './WorkspaceContext';
import { CloseButton, Dialog, Icon, Initials, ProjectArt, btnPrimary, btnSecondary } from './ui';

const ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer',
};

const ROLE_SHORT_HINTS: Record<WorkspaceRole, string> = {
  owner: 'Full access, sharing & delete',
  editor: 'Can research, review & edit',
  viewer: 'Read-only access',
};

export default function ShareProjectModal({
  project,
  onClose,
}: {
  project: Project;
  onClose: () => void;
}) {
  const { refreshProjects, activeId, setActiveId } = useWorkspace();

  const [members, setMembers] = useState<CampaignMemberItem[]>([]);
  const [invitations, setInvitations] = useState<CampaignInvitationItem[]>([]);
  const [isShared, setIsShared] = useState<boolean>(Boolean(project.isShared));
  const [memberCount, setMemberCount] = useState<number>(project.memberCount ?? 1);
  const [canManage, setCanManage] = useState<boolean>((project.role ?? 'owner') === 'owner');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Quick 1-click invite link
  const [linkRole, setLinkRole] = useState<WorkspaceRole>('editor');
  const [linkMaxUses, setLinkMaxUses] = useState<number>(5);
  const [linkExpiresDays, setLinkExpiresDays] = useState<number>(7);
  const [showMoreLinkOptions, setShowMoreLinkOptions] = useState(false);
  const [creatingLink, setCreatingLink] = useState(false);
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  // Add by email
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<WorkspaceRole>('editor');
  const [addingMember, setAddingMember] = useState(false);

  const loadAccess = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authenticatedFetch(`/api/projects/${encodeURIComponent(project.id)}/members`, {
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || data.error || 'Could not load project sharing details.');
      }
      setMembers(Array.isArray(data.members) ? data.members : []);
      setInvitations(Array.isArray(data.invitations) ? data.invitations : []);
      setIsShared(Boolean(data.isShared));
      setMemberCount(typeof data.memberCount === 'number' ? data.memberCount : 1);
      setCanManage(Boolean(data.canManage));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load project access.');
    } finally {
      setLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    void loadAccess();
  }, [loadAccess]);

  const copyToClipboard = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2500);
      return true;
    } catch {
      return false;
    }
  };

  const handleQuickCopyInviteLink = async () => {
    if (creatingLink) return;
    setCreatingLink(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/projects/${encodeURIComponent(project.id)}/invitations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: linkRole,
          maxUses: linkMaxUses,
          expiresInDays: linkExpiresDays,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not create invite link.');
      const url = typeof data.inviteUrl === 'string' ? data.inviteUrl : null;
      setGeneratedUrl(url);
      if (url) {
        const copied = await copyToClipboard(url);
        setNotice(
          copied
            ? `${ROLE_LABELS[linkRole]} invite link copied to clipboard! Paste it in Slack or email.`
            : `${ROLE_LABELS[linkRole]} invite link created below.`,
        );
      }
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not generate invite link.');
    } finally {
      setCreatingLink(false);
    }
  };

  const handleInviteByEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || addingMember) return;
    setAddingMember(true);
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(`/api/projects/${encodeURIComponent(project.id)}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not invite member.');
      setInviteEmail('');
      if (data.addedDirectly) {
        setGeneratedUrl(null);
        setNotice(
          `Added ${data.member.displayName} as ${ROLE_LABELS[inviteRole]}. This project is now Shared.`,
        );
        await refreshProjects();
      } else if (data.inviteUrl) {
        setGeneratedUrl(data.inviteUrl);
        const copied = await copyToClipboard(data.inviteUrl);
        setNotice(
          copied
            ? 'No MARCOM account found for that email — copied an email-locked invite link to your clipboard.'
            : 'No MARCOM account found for that email — share the email-locked invite link below.',
        );
      }
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not invite member.');
    } finally {
      setAddingMember(false);
    }
  };

  const handleRoleChange = async (userId: string, nextRole: WorkspaceRole) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(userId)}`,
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
    const label = member.isCurrentUser
      ? `leave "${project.name}"`
      : `remove ${member.displayName} from "${project.name}"`;
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(member.userId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || data.error || 'Could not remove member.');
      const refreshed = await refreshProjects();
      if (data.removedSelf) {
        if (activeId === project.id && refreshed.length > 0) {
          setActiveId(refreshed[0]!.id);
        }
        onClose();
        return;
      }
      setNotice(
        data.isShared
          ? `Removed ${member.displayName}.`
          : `Removed ${member.displayName}. This project is now Personal again.`,
      );
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove member.');
    }
  };

  const handleRevokeInvite = async (invitationId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(project.id)}/invitations/${encodeURIComponent(invitationId)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || data.error || 'Could not revoke invitation.');
      }
      setNotice('Invite link revoked.');
      await loadAccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke invite.');
    }
  };

  return (
    <Dialog label={`Share ${project.name}`} onClose={onClose} width={560}>
      <div className="flex flex-col gap-5 p-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ProjectArt seed={project.id} size={42} radius={12} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 truncate text-lg font-semibold text-[#F1F2F4]">
                  Share &ldquo;{project.name}&rdquo;
                </h2>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                    isShared
                      ? 'border border-[#3B3577] bg-[#26224A] text-[#CFC8FF]'
                      : 'border border-[#2E6B75] bg-[#12313A] text-[#9BE6EE]'
                  }`}
                >
                  <Icon name={isShared ? 'users' : 'shield'} size={11} />
                  {isShared ? `Shared · ${memberCount}` : 'Personal'}
                </span>
              </div>
              <p className="m-0 mt-0.5 text-xs text-[#8A909C]">
                {isShared
                  ? 'Collaborators share prospects, reviews, and outreach drafts for this project only.'
                  : 'Invite teammates — this project automatically becomes Shared when someone joins.'}
              </p>
            </div>
          </div>
          <CloseButton onClick={onClose} />
        </div>

        {error && (
          <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
            {error}
          </div>
        )}

        {notice && (
          <div className="rounded-xl border border-[#2E6B75] bg-[#12313A] px-3.5 py-2.5 text-xs text-[#9BE6EE]">
            {notice}
          </div>
        )}

        {/* 1-Click Invite Link Bar (Owner only) */}
        {canManage && (
          <div className="flex flex-col gap-3 rounded-2xl border border-[#262C36] bg-[#101319] p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[#F1F2F4]">
                Quick invite link
              </span>
              <button
                type="button"
                onClick={() => setShowMoreLinkOptions((v) => !v)}
                className="text-[11px] font-medium text-[#5ED3DF] hover:underline"
              >
                {showMoreLinkOptions ? 'Hide options' : 'More options'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Invite link role"
                value={linkRole}
                onChange={(e) => setLinkRole(e.target.value as WorkspaceRole)}
                className="h-10 rounded-xl border border-[#2A2F39] bg-[#171A20] px-3 text-xs font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
              >
                <option value="editor">Can edit (Editor)</option>
                <option value="viewer">Can view (Viewer)</option>
                <option value="owner">Full access (Owner)</option>
              </select>
              <button
                type="button"
                disabled={creatingLink}
                onClick={() => void handleQuickCopyInviteLink()}
                className={`${btnPrimary} !h-10 flex-1 !px-4 text-xs`}
              >
                <Icon name={copiedUrl ? 'check' : 'link'} size={14} />
                {creatingLink
                  ? 'Creating link…'
                  : copiedUrl
                    ? 'Link copied!'
                    : 'Copy invite link'}
              </button>
            </div>

            {showMoreLinkOptions && (
              <div className="grid grid-cols-2 gap-2 pt-1">
                <label className="flex flex-col gap-1 text-[11px] text-[#8A909C]">
                  Max uses
                  <select
                    value={linkMaxUses}
                    onChange={(e) => setLinkMaxUses(Number(e.target.value))}
                    className="h-8 rounded-lg border border-[#2A2F39] bg-[#171A20] px-2.5 text-xs text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                  >
                    <option value={1}>1 use</option>
                    <option value={5}>5 uses</option>
                    <option value={10}>10 uses</option>
                    <option value={25}>25 uses</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-[#8A909C]">
                  Expires after
                  <select
                    value={linkExpiresDays}
                    onChange={(e) => setLinkExpiresDays(Number(e.target.value))}
                    className="h-8 rounded-lg border border-[#2A2F39] bg-[#171A20] px-2.5 text-xs text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                  >
                    <option value={1}>1 day</option>
                    <option value={7}>7 days</option>
                    <option value={30}>30 days</option>
                  </select>
                </label>
              </div>
            )}

            {generatedUrl && (
              <div className="flex items-center gap-2 rounded-xl border border-[#2E6B75]/60 bg-[#0C1216] p-2">
                <input
                  type="text"
                  readOnly
                  value={generatedUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="min-w-0 flex-1 bg-transparent px-1.5 text-[11.5px] text-[#C9CDD4] outline-none"
                />
                <button
                  type="button"
                  onClick={() => void copyToClipboard(generatedUrl)}
                  className={`${btnSecondary} !h-7 !px-2.5 text-[11px]`}
                >
                  <Icon name={copiedUrl ? 'check' : 'copy'} size={12} />
                  {copiedUrl ? 'Copied' : 'Copy'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Direct Add by Email (Owner only) */}
        {canManage && (
          <form onSubmit={handleInviteByEmail} className="flex flex-col gap-2">
            <label htmlFor="share-project-email" className="text-xs font-semibold text-[#C9CDD4]">
              Or add someone directly by email
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="share-project-email"
                type="email"
                required
                placeholder="colleague@company.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                className="h-10 min-w-[180px] flex-1 rounded-xl border border-[#2A2F39] bg-[#0E1014] px-3 text-xs text-[#F1F2F4] outline-none placeholder:text-[#5C616B] focus:border-[#5ED3DF]"
              />
              <select
                aria-label="Member role"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as WorkspaceRole)}
                className="h-10 rounded-xl border border-[#2A2F39] bg-[#0E1014] px-2.5 text-xs font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
              >
                <option value="editor">Editor</option>
                <option value="viewer">Viewer</option>
                <option value="owner">Owner</option>
              </select>
              <button
                type="submit"
                disabled={addingMember}
                className={`${btnSecondary} !h-10 !px-3.5 text-xs`}
              >
                {addingMember ? 'Adding…' : 'Invite'}
              </button>
            </div>
          </form>
        )}

        {/* People with access */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#8A909C]">
              People with access ({members.length})
            </span>
          </div>
          <div className="flex max-h-[220px] flex-col divide-y divide-[#22262E] overflow-y-auto rounded-2xl border border-[#22262E] bg-[#0E1014]">
            {loading ? (
              <div className="p-3.5 text-xs text-[#8A909C]">Loading members…</div>
            ) : members.length === 0 ? (
              <div className="p-3.5 text-xs text-[#8A909C]">Only you have access to this project.</div>
            ) : (
              members.map((member) => (
                <div
                  key={member.userId}
                  className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Initials name={member.displayName} size={32} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-[#F1F2F4]">
                          {member.displayName}
                        </span>
                        {member.isCurrentUser && (
                          <span className="rounded bg-[#1F232B] px-1.5 py-0.5 text-[10px] font-semibold text-[#9BA1AE]">
                            You
                          </span>
                        )}
                      </div>
                      <p className="m-0 truncate text-[11px] text-[#8A909C]">{member.email}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {canManage && !member.isProjectCreator ? (
                      <select
                        aria-label={`Role for ${member.displayName}`}
                        value={member.role}
                        onChange={(e) =>
                          void handleRoleChange(member.userId, e.target.value as WorkspaceRole)
                        }
                        className="h-7 rounded-lg border border-[#2A2F39] bg-[#171A20] px-2 text-[11.5px] font-semibold text-[#F1F2F4] outline-none focus:border-[#5ED3DF]"
                      >
                        <option value="owner">Owner</option>
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    ) : (
                      <span
                        title={ROLE_SHORT_HINTS[member.role]}
                        className="rounded-lg border border-[#262B35] bg-[#151820] px-2.5 py-1 text-[11px] font-semibold text-[#C9CDD4]"
                      >
                        {ROLE_LABELS[member.role]}
                      </span>
                    )}

                    {!member.isProjectCreator && (canManage || member.isCurrentUser) && (
                      <button
                        type="button"
                        onClick={() => void handleRemoveMember(member)}
                        className="h-7 rounded-lg border border-red-500/25 bg-red-500/10 px-2 text-[11px] font-semibold text-red-300 transition hover:bg-red-500/20"
                      >
                        {member.isCurrentUser ? 'Leave' : 'Remove'}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Active invite links */}
        {canManage && invitations.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8A909C]">
              Active invite links ({invitations.length})
            </span>
            <div className="flex max-h-[140px] flex-col divide-y divide-[#22262E] overflow-y-auto rounded-xl border border-[#22262E] bg-[#0E1014]">
              {invitations.map((inv) => (
                <div
                  key={inv.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center gap-1.5 text-[#C9CDD4]">
                    <span className="rounded bg-[#1F232B] px-1.5 py-0.5 font-semibold text-[#5ED3DF]">
                      {ROLE_LABELS[inv.role]}
                    </span>
                    <span>{inv.email ? inv.email : 'Open link'}</span>
                    <span className="text-[#8A909C]">
                      · {inv.useCount}/{inv.maxUses} used
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRevokeInvite(inv.id)}
                    className="rounded-md border border-red-500/30 px-2 py-0.5 text-[11px] font-semibold text-red-300 hover:bg-red-500/15"
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#22262E] pt-3.5 text-[11.5px] text-[#8A909C]">
          <span>Owners can share &amp; delete · Editors edit · Viewers read-only</span>
          <Link
            href="/settings"
            onClick={onClose}
            className="font-semibold text-[#5ED3DF] no-underline hover:underline"
          >
            More settings →
          </Link>
        </div>
      </div>
    </Dialog>
  );
}
