import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import type { ActorContext } from '@/db/local-actor';
import { auditEvents, users, workspaceMemberships, workspaces } from '@/db/schema';
import { validateEmail } from './password';
import { buildPersonalWorkspaceName, buildPersonalWorkspaceSlug } from './register';

const STATE_TTL_MS = 10 * 60 * 1000;

function stripQuotes(val: string | undefined): string {
  if (!val) return '';
  return val.trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
}

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string | null;
  isConfigured: boolean;
}

export function getGoogleOAuthConfig(
  env: Record<string, string | undefined> = process.env,
): GoogleOAuthConfig {
  const clientId = stripQuotes(env.GOOGLE_CLIENT_ID);
  const clientSecret = stripQuotes(env.GOOGLE_CLIENT_SECRET);
  const redirectUri = stripQuotes(env.GOOGLE_REDIRECT_URI) || null;
  return {
    clientId,
    clientSecret,
    redirectUri,
    isConfigured: Boolean(clientId && clientSecret),
  };
}

function getStateSigningSecret(env: Record<string, string | undefined> = process.env): string {
  return (
    stripQuotes(env.AUTH_SECRET) ||
    stripQuotes(env.GOOGLE_CLIENT_SECRET) ||
    'marcom-google-oauth-local-dev-state-secret-key-32b'
  );
}

export interface GoogleOAuthStatePayload {
  returnOrigin?: string;
  returnTo?: string;
}

export function createGoogleOAuthState(
  payload: GoogleOAuthStatePayload,
  secret = getStateSigningSecret(),
  nowMs = Date.now(),
): string {
  const data = {
    nonce: randomBytes(12).toString('base64url'),
    returnOrigin: payload.returnOrigin,
    returnTo: payload.returnTo || '/',
    exp: nowMs + STATE_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyGoogleOAuthState(
  state: string | null | undefined,
  secret = getStateSigningSecret(),
  nowMs = Date.now(),
): {
  valid: boolean;
  returnOrigin?: string;
  returnTo?: string;
  error?: string;
} {
  if (!state) return { valid: false, error: 'Missing OAuth state parameter.' };
  const parts = state.split('.');
  if (parts.length !== 2) return { valid: false, error: 'Malformed OAuth state parameter.' };

  const [encoded, submittedSig] = parts;
  const expectedSig = createHmac('sha256', secret).update(encoded!).digest('base64url');
  const a = Buffer.from(submittedSig!, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, error: 'Invalid OAuth state signature.' };
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8')) as {
      exp?: number;
      returnOrigin?: string;
      returnTo?: string;
    };
    if (!parsed.exp || parsed.exp <= nowMs) {
      return {
        valid: false,
        returnOrigin: parsed.returnOrigin,
        returnTo: parsed.returnTo,
        error: 'Google sign-in session expired. Please try again.',
      };
    }
    return {
      valid: true,
      returnOrigin: parsed.returnOrigin,
      returnTo: parsed.returnTo || '/',
    };
  } catch {
    return { valid: false, error: 'Invalid OAuth state payload.' };
  }
}

export function buildGoogleAuthUrl(
  redirectUri: string,
  state: string,
  clientId = getGoogleOAuthConfig().clientId,
): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

export interface GoogleUserProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

export async function exchangeGoogleCodeAndFetchProfile(
  code: string,
  redirectUri: string,
): Promise<GoogleUserProfile> {
  const { clientId, clientSecret, isConfigured } = getGoogleOAuthConfig();
  if (!isConfigured) {
    throw new Error('Google OAuth is not configured on this server.');
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });

  if (!tokenRes.ok) {
    throw new Error(`Google token exchange failed (HTTP ${tokenRes.status}).`);
  }

  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) {
    throw new Error('Google did not return an access token.');
  }

  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });

  if (!userRes.ok) {
    throw new Error(`Failed to fetch Google user profile (HTTP ${userRes.status}).`);
  }

  const profile = (await userRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    given_name?: string;
  };

  if (!profile.sub || !profile.email) {
    throw new Error('Google profile did not include a valid email address.');
  }

  const displayName =
    (profile.name || profile.given_name || profile.email.split('@')[0] || 'MARCOM User')
      .trim()
      .slice(0, 160);

  return {
    sub: profile.sub,
    email: profile.email,
    emailVerified: Boolean(profile.email_verified),
    displayName,
  };
}

export async function authenticateOrRegisterGoogleUser(
  profile: GoogleUserProfile,
  database: MarcomDatabase = getDatabase(),
  now: Date = new Date(),
): Promise<{
  actor: ActorContext;
  displayName: string;
  email: string;
  credentialVersion: number;
}> {
  if (!profile.emailVerified) {
    throw new Error('Your Google account email address must be verified to sign in.');
  }

  const emailNormalized = validateEmail(profile.email);
  const displayName = profile.displayName.trim().slice(0, 160) || 'MARCOM User';

  return database.transaction(async (transaction) => {
    const [existingUser] = await transaction
      .select({
        id: users.id,
        displayName: users.displayName,
        status: users.status,
        credentialVersion: users.credentialVersion,
      })
      .from(users)
      .where(eq(users.emailNormalized, emailNormalized))
      .limit(1);

    if (existingUser) {
      if (existingUser.status === 'disabled') {
        throw new Error('This account has been disabled.');
      }

      const nextCredentialVersion = Math.max(1, existingUser.credentialVersion);
      await transaction
        .update(users)
        .set({
          status: 'active',
          credentialVersion: nextCredentialVersion,
          lastLoginAt: now,
          updatedAt: now,
        })
        .where(eq(users.id, existingUser.id));

      const [existingMembership] = await transaction
        .select({
          workspaceId: workspaceMemberships.workspaceId,
          membershipId: workspaceMemberships.id,
          role: workspaceMemberships.role,
          workspaceKind: workspaces.kind,
          workspaceName: workspaces.name,
        })
        .from(workspaceMemberships)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
        .where(
          and(
            eq(workspaceMemberships.userId, existingUser.id),
            eq(workspaceMemberships.status, 'active'),
            eq(workspaces.status, 'active'),
          ),
        )
        .orderBy(asc(workspaces.kind))
        .limit(1);

      if (existingMembership) {
        return {
          actor: {
            workspaceId: existingMembership.workspaceId,
            userId: existingUser.id,
            membershipId: existingMembership.membershipId,
            role: (existingMembership.role as ActorContext['role']) ?? 'owner',
            workspaceKind: (existingMembership.workspaceKind as ActorContext['workspaceKind']) ?? 'personal',
            workspaceName: existingMembership.workspaceName,
          },
          displayName: existingUser.displayName,
          email: emailNormalized,
          credentialVersion: nextCredentialVersion,
        };
      }

      // Provision a Personal Workspace if existing user had none
      const workspaceId = randomUUID();
      const membershipId = randomUUID();
      const workspaceName = buildPersonalWorkspaceName(existingUser.displayName);
      const workspaceSlug = buildPersonalWorkspaceSlug(existingUser.id);

      await transaction.insert(workspaces).values({
        id: workspaceId,
        name: workspaceName,
        slug: workspaceSlug,
        kind: 'personal',
        status: 'active',
        defaultTimezone: 'Europe/London',
        createdAt: now,
        updatedAt: now,
      });

      await transaction.insert(workspaceMemberships).values({
        id: membershipId,
        workspaceId,
        userId: existingUser.id,
        role: 'owner',
        status: 'active',
        joinedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      return {
        actor: {
          workspaceId,
          userId: existingUser.id,
          membershipId,
          role: 'owner',
          workspaceKind: 'personal',
          workspaceName,
        },
        displayName: existingUser.displayName,
        email: emailNormalized,
        credentialVersion: nextCredentialVersion,
      };
    }

    // Brand-new Google SSO user -> create User + Personal Workspace + Owner Membership
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const membershipId = randomUUID();
    const workspaceName = buildPersonalWorkspaceName(displayName);
    const workspaceSlug = buildPersonalWorkspaceSlug(userId);

    await transaction.insert(users).values({
      id: userId,
      email: profile.email.trim(),
      emailNormalized,
      displayName,
      authMethod: 'sso',
      usernameNormalized: null,
      passwordHash: null,
      credentialVersion: 1,
      passwordChangedAt: null,
      status: 'active',
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await transaction.insert(workspaces).values({
      id: workspaceId,
      name: workspaceName,
      slug: workspaceSlug,
      kind: 'personal',
      status: 'active',
      defaultTimezone: 'Europe/London',
      createdAt: now,
      updatedAt: now,
    });

    await transaction.insert(workspaceMemberships).values({
      id: membershipId,
      workspaceId,
      userId,
      role: 'owner',
      status: 'active',
      joinedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await transaction.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId,
      actorType: 'membership',
      actorMembershipId: membershipId,
      action: 'auth.sso_registered',
      subjectType: 'user',
      subjectId: userId,
      safeDiff: {
        provider: 'google',
        workspaceKind: 'personal',
        role: 'owner',
      },
      createdAt: now,
    });

    return {
      actor: {
        workspaceId,
        userId,
        membershipId,
        role: 'owner',
        workspaceKind: 'personal',
        workspaceName,
      },
      displayName,
      email: emailNormalized,
      credentialVersion: 1,
    };
  });
}
