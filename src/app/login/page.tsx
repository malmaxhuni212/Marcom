'use client';

import { FormEvent, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { setClientAccessMode } from '@/auth/client';

function safeReturnTo(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialMode = searchParams.get('mode') === 'register' ? 'register' : 'signin';
  const [mode, setMode] = useState<'signin' | 'register'>(initialMode);

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const returnTo = safeReturnTo(searchParams.get('returnTo'));

  useEffect(() => {
    const oauthErr = searchParams.get('error');
    if (oauthErr) {
      setError(oauthErr);
    }
  }, [searchParams]);

  async function submitSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const response = await fetch('/api/v1/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { detail?: string } | null;
        if (response.status === 429) {
          setError('Too many failed sign-in attempts. Please wait a few minutes and try again.');
        } else if (response.status >= 500) {
          setError('Sign-in failed due to a server or database error. Please verify database connectivity and try again.');
        } else if (response.status === 403) {
          setError('Sign-in request was rejected because the browser origin does not match APP_ORIGIN.');
        } else {
          setError(data?.detail || 'The email/username or password is incorrect.');
        }
        return;
      }
      setClientAccessMode('team');
      router.replace(returnTo);
      router.refresh();
    } catch {
      setError('Sign-in could not be completed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function submitRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const payload: Record<string, string> = {
        displayName: displayName.trim(),
        email: email.trim(),
        password,
      };
      if (username.trim()) {
        payload.username = username.trim();
      }
      const response = await fetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { detail?: string } | null;
        setError(data?.detail || 'Account registration could not be completed. Please check your details.');
        return;
      }
      setClientAccessMode('team');
      router.replace(returnTo);
      router.refresh();
    } catch {
      setError('Account registration could not be completed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  function handleGoogleSignIn() {
    setError('');
    window.location.href = `/api/v1/auth/google?returnTo=${encodeURIComponent(returnTo)}`;
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#08080c] px-6 py-12 text-white">
      <section className="w-full max-w-md rounded-3xl border border-white/10 bg-[#11131b] p-8 shadow-2xl">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-semibold uppercase tracking-[0.28em] text-cyan-300">MARCOM</p>
          <Link
            href="/"
            className="text-xs font-semibold text-cyan-300 transition hover:text-cyan-200 hover:underline"
          >
            ← Continue as Guest
          </Link>
        </div>

        <h1 className="mt-4 text-3xl font-semibold">
          {mode === 'signin' ? 'Welcome back' : 'Create your account'}
        </h1>
        <p className="mt-2 text-sm leading-6 text-white/60">
          {mode === 'signin'
            ? 'Sign in to your personal workspace or shared team account.'
            : 'Get your own private MARCOM workspace to run campaigns, prospect research, and outreach.'}
        </p>

        {/* Mode Switcher Tabs */}
        <div
          role="tablist"
          aria-label="Authentication mode"
          className="mt-6 grid grid-cols-2 rounded-xl border border-white/10 bg-black/30 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'signin'}
            onClick={() => {
              setMode('signin');
              setError('');
            }}
            className={`rounded-lg py-2 text-sm font-semibold transition ${
              mode === 'signin'
                ? 'bg-white text-black shadow'
                : 'text-white/60 hover:text-white'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            onClick={() => {
              setMode('register');
              setError('');
            }}
            className={`rounded-lg py-2 text-sm font-semibold transition ${
              mode === 'register'
                ? 'bg-white text-black shadow'
                : 'text-white/60 hover:text-white'
            }`}
          >
            Create Account
          </button>
        </div>

        {/* 1-Click Google OAuth Button */}
        <div className="mt-6">
          <button
            type="button"
            onClick={handleGoogleSignIn}
            className="flex w-full items-center justify-center gap-3 rounded-xl border border-white/15 bg-white/5 px-4 py-3 text-sm font-semibold text-white transition hover:border-cyan-300/50 hover:bg-white/10"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#EA4335"
                d="M12 10.2v3.9h5.5c-.24 1.26-.96 2.33-2.04 3.05l3.3 2.56c1.92-1.77 3.04-4.38 3.04-7.51 0-.72-.06-1.42-.19-2H12z"
              />
              <path
                fill="#34A853"
                d="M12 22c2.7 0 4.96-.89 6.62-2.42l-3.3-2.56c-.9.6-2.06.96-3.32.96-2.55 0-4.71-1.72-5.48-4.04H3.11v2.64C4.76 19.86 8.12 22 12 22z"
              />
              <path
                fill="#4A90E2"
                d="M6.52 13.94A5.98 5.98 0 0 1 6.2 12c0-.68.12-1.34.32-1.94V7.42H3.11A9.98 9.98 0 0 0 2 12c0 1.61.39 3.14 1.11 4.58l3.41-2.64z"
              />
              <path
                fill="#FBBC05"
                d="M12 6.02c1.47 0 2.79.5 3.83 1.5l2.87-2.87C16.95 3.02 14.7 2 12 2 8.12 2 4.76 4.14 3.11 7.42l3.41 2.64c.77-2.32 2.93-4.04 5.48-4.04z"
              />
            </svg>
            Continue with Google
          </button>
        </div>

        <div className="my-6 flex items-center gap-3">
          <div className="h-px flex-1 bg-white/10" />
          <span className="text-xs uppercase tracking-wider text-white/40">or with password</span>
          <div className="h-px flex-1 bg-white/10" />
        </div>

        {mode === 'signin' ? (
          <form className="space-y-4" onSubmit={submitSignIn}>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="username">
                Email or Username
              </label>
              <input
                id="username"
                name="username"
                autoComplete="username"
                placeholder="you@company.com or username"
                required
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="password">
                Password
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            {error ? (
              <p role="alert" className="rounded-xl border border-red-400/30 bg-red-500/10 px-3.5 py-2.5 text-xs leading-5 text-red-200">
                {error}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black transition hover:bg-cyan-100 disabled:cursor-wait disabled:opacity-60"
            >
              {submitting ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        ) : (
          <form className="space-y-4" onSubmit={submitRegister}>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="displayName">
                Full Name
              </label>
              <input
                id="displayName"
                name="displayName"
                autoComplete="name"
                placeholder="Alex Morgan"
                required
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="email">
                Email Address
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                placeholder="alex@company.com"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-white/80" htmlFor="reg-username">
                Username <span className="text-xs font-normal text-white/40">(optional)</span>
              </label>
              <input
                id="reg-username"
                name="username"
                autoComplete="username"
                placeholder="alex.morgan"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="reg-password">
                Password <span className="text-xs font-normal text-white/40">(8+ chars, 1 uppercase &amp; 1 number)</span>
              </label>
              <input
                id="reg-password"
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={64}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-xl border border-white/15 bg-black/20 px-4 py-3 text-sm outline-none transition focus:border-cyan-300"
              />
            </div>
            {error ? (
              <p role="alert" className="rounded-xl border border-red-400/30 bg-red-500/10 px-3.5 py-2.5 text-xs leading-5 text-red-200">
                {error}
              </p>
            ) : null}
            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black transition hover:bg-cyan-100 disabled:cursor-wait disabled:opacity-60"
            >
              {submitting ? 'Creating workspace...' : 'Create Personal Workspace'}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
