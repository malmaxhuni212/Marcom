'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { authenticatedFetch, setClientAccessMode } from '@/auth/client';

interface InvitePreviewResponse {
  valid: boolean;
  kind?: 'campaign' | 'workspace';
  reason?: string;
  campaignId?: string;
  campaignName?: string;
  workspaceName?: string;
  role?: 'owner' | 'editor' | 'viewer';
  invitedByName?: string;
  restrictedEmail?: string | null;
  expiresAt?: string;
  isAuthenticated?: boolean;
  currentUserDisplayName?: string | null;
}

export default function AcceptInvitePage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const token = params?.token ?? '';

  const [preview, setPreview] = useState<InvitePreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    setLoading(true);
    fetch(`/api/v1/invitations/${encodeURIComponent(token)}`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((data: InvitePreviewResponse) => {
        if (!cancelled) setPreview(data);
      })
      .catch(() => {
        if (!cancelled) setPreview({ valid: false, reason: 'Could not load invitation details.' });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function handleAccept() {
    if (!token || accepting) return;
    setAccepting(true);
    setError(null);
    try {
      const response = await authenticatedFetch(
        `/api/v1/invitations/${encodeURIComponent(token)}`,
        { method: 'POST' },
      );
      const data = (await response.json().catch(() => null)) as {
        detail?: string;
        error?: string;
        campaignId?: string;
      } | null;
      if (!response.ok) {
        setError(data?.detail || data?.error || 'Could not accept invitation.');
        return;
      }
      setClientAccessMode('team');
      try {
        if (data?.campaignId) {
          window.localStorage.setItem('marcom_active_project', data.campaignId);
        } else {
          window.localStorage.removeItem('marcom_active_project');
        }
      } catch {
        // Ignore storage error
      }
      router.replace(data?.campaignId ? `/?project=${encodeURIComponent(data.campaignId)}` : '/');
      router.refresh();
    } catch {
      setError('Could not complete joining. Please try again.');
    } finally {
      setAccepting(false);
    }
  }

  const returnTo = `/invite/${encodeURIComponent(token)}`;

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#08080c] px-6 py-12 text-white">
      <section className="w-full max-w-md rounded-3xl border border-white/10 bg-[#11131b] p-8 shadow-2xl">
        <p className="text-sm font-semibold uppercase tracking-[0.28em] text-cyan-300">MARCOM</p>

        {loading ? (
          <div className="mt-6 text-sm text-white/60">Checking invitation link…</div>
        ) : !preview?.valid ? (
          <div className="mt-5 space-y-4">
            <h1 className="text-2xl font-semibold">Invitation unavailable</h1>
            <p className="text-sm leading-6 text-white/60">
              {preview?.reason || 'This invitation link is invalid or has expired.'}
            </p>
            <Link
              href="/"
              className="inline-flex w-full items-center justify-center rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black no-underline transition hover:bg-cyan-100"
            >
              Go to MARCOM
            </Link>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div>
              <span className="inline-flex items-center rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-cyan-200">
                {preview.kind === 'campaign' ? 'Project Invitation' : 'Shared Workspace Invitation'}
              </span>
              <h1 className="mt-3 text-2xl font-semibold">
                Join {preview.campaignName || preview.workspaceName}
              </h1>
              <p className="mt-2 text-sm leading-6 text-white/65">
                <span className="font-semibold text-white">{preview.invitedByName}</span> invited you
                to collaborate as{' '}
                <span className="font-semibold capitalize text-cyan-300">{preview.role}</span>.
              </p>
              {preview.restrictedEmail && (
                <p className="mt-2 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Restricted to account matching <strong>{preview.restrictedEmail}</strong>.
                </p>
              )}
            </div>

            {error && (
              <p role="alert" className="rounded-xl border border-red-400/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
                {error}
              </p>
            )}

            {preview.isAuthenticated ? (
              <div className="space-y-3">
                <p className="text-xs text-white/50">
                  Signed in as <span className="font-semibold text-white">{preview.currentUserDisplayName}</span>
                </p>
                <button
                  type="button"
                  disabled={accepting}
                  onClick={() => void handleAccept()}
                  className="w-full rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black transition hover:bg-cyan-100 disabled:opacity-60"
                >
                  {accepting
                    ? 'Joining…'
                    : `Accept & Open ${preview.campaignName || preview.workspaceName}`}
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <Link
                  href={`/login?returnTo=${encodeURIComponent(returnTo)}`}
                  className="inline-flex w-full items-center justify-center rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black no-underline transition hover:bg-cyan-100"
                >
                  Sign In to Join
                </Link>
                <Link
                  href={`/login?mode=register&returnTo=${encodeURIComponent(returnTo)}`}
                  className="inline-flex w-full items-center justify-center rounded-xl border border-white/15 bg-white/5 px-4 py-3 text-sm font-semibold text-white no-underline transition hover:bg-white/10"
                >
                  Create Account to Join
                </Link>
              </div>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
