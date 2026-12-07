'use client';

import { useCallback, useEffect, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import type { AdminUserSummary } from '@/app/api/v1/admin/users/route';
import { useWorkspace } from './WorkspaceContext';
import { Icon, Spinner, btnSecondary, card } from './ui';

/**
 * Admin-only "Model Access / Users" management panel.
 * Rendered exclusively when logged in as the MARCOM system admin account.
 */
export default function AdminModelAccessPanel() {
  const { isAdmin, isGuest } = useWorkspace();
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingUserId, setUpdatingUserId] = useState<string | null>(null);

  const fetchUsers = useCallback(async (): Promise<{
    users: AdminUserSummary[];
    error: string | null;
  }> => {
    try {
      const response = await authenticatedFetch('/api/v1/admin/users');
      const data = (await response.json().catch(() => ({}))) as {
        users?: AdminUserSummary[];
        error?: string;
      };
      if (!response.ok) {
        return { users: [], error: data.error || 'Could not load MARCOM users.' };
      }
      return { users: data.users ?? [], error: null };
    } catch (err) {
      return {
        users: [],
        error: err instanceof Error ? err.message : 'Failed to load users.',
      };
    }
  }, []);

  const refreshUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await fetchUsers();
    setUsers(result.users);
    setError(result.error);
    setLoading(false);
  }, [fetchUsers]);

  useEffect(() => {
    if (!isAdmin || isGuest) return;
    let cancelled = false;
    void fetchUsers().then((result) => {
      if (cancelled) return;
      setUsers(result.users);
      setError(result.error);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isAdmin, isGuest, fetchUsers]);

  if (!isAdmin || isGuest) return null;

  const togglePaidAccess = async (user: AdminUserSummary) => {
    if (user.isAdmin || updatingUserId) return;
    const nextValue = !user.canUsePaidModels;
    setUpdatingUserId(user.id);
    setError(null);
    try {
      const response = await authenticatedFetch(`/api/v1/admin/users/${user.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canUsePaidModels: nextValue }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        user?: AdminUserSummary;
        error?: string;
      };
      if (!response.ok || !data.user) {
        throw new Error(data.error || 'Could not update user permission.');
      }
      setUsers((prev) => prev.map((item) => (item.id === user.id ? data.user! : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update user permission.');
    } finally {
      setUpdatingUserId(null);
    }
  };

  return (
    <section className={`${card} flex flex-col gap-4 border-[#2B2752] bg-[#141322]/75 p-6`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Icon name="sparkle" size={16} className="text-[#B1A6FF]" />
            <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">
              Admin · Model Access &amp; Users
            </h2>
            <span className="rounded-full border border-[#3E3770] bg-[#1F1C3A] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#C7BFFF]">
              Admin only
            </span>
          </div>
          <p className="m-0 text-sm text-[#A7ADB8]">
            Control which registered MARCOM users can access paid AI models (Gemini, Perplexity, OpenAI). Newly registered users default to free models only until approved here.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshUsers()}
          disabled={loading}
          className={`${btnSecondary} !h-9 !px-3.5 text-xs`}
        >
          <Icon name="refresh" size={14} /> Refresh
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-[#5A2D29] bg-[#2A1715] px-3.5 py-2.5 text-xs text-[#F7B1AA]">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2.5 py-4 text-sm text-[#A7ADB8]">
          <Spinner /> Loading registered users…
        </div>
      ) : users.length === 0 ? (
        <div className="rounded-xl border border-[#22262E] bg-[#0E1014] p-4 text-sm text-[#8A909C]">
          No registered user accounts found yet.
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-[#22262E] overflow-hidden rounded-xl border border-[#22262E] bg-[#0E1014]">
          {users.map((user) => {
            const busy = updatingUserId === user.id;
            const enabled = user.canUsePaidModels;
            return (
              <div
                key={user.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-semibold text-[#F1F2F4]">
                      {user.displayName}
                    </span>
                    {user.isAdmin && (
                      <span className="rounded-full border border-[#3E3770] bg-[#1F1C3A] px-2 py-0.5 text-[10px] font-bold text-[#C7BFFF]">
                        System Admin
                      </span>
                    )}
                    <span className="rounded-full border border-[#2A2F39] bg-[#171A20] px-2 py-0.5 text-[10px] font-medium uppercase text-[#8A909C]">
                      {user.authMethod}
                    </span>
                  </div>
                  <span className="truncate text-xs text-[#8A909C]">
                    {user.email}
                    {user.username ? ` · @${user.username}` : ''}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                      enabled
                        ? 'border-[#2F6B4B] bg-[#10261B] text-[#8EE6B6]'
                        : 'border-[#2A2F39] bg-[#171A20] text-[#A7ADB8]'
                    }`}
                  >
                    {enabled ? 'Paid + Free models' : 'Free models only'}
                  </span>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={`Toggle paid model access for ${user.displayName}`}
                    disabled={user.isAdmin || busy}
                    onClick={() => void togglePaidAccess(user)}
                    title={
                      user.isAdmin
                        ? 'System admin always has paid model access'
                        : enabled
                          ? 'Click to revoke paid model access'
                          : 'Click to approve paid model access'
                    }
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                      enabled
                        ? 'border-[#5BD69A] bg-[#2F6B4B]'
                        : 'border-[#3A3F4A] bg-[#22262E]'
                    } ${user.isAdmin ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-[#F1F2F4] transition ${
                        enabled ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
