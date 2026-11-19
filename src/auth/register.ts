import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import type { ActorContext } from '@/db/local-actor';
import { auditEvents, users, workspaceMemberships, workspaces } from '@/db/schema';
import {
  deriveUsernameCandidate,
  hashUserPassword,
  validateEmail,
  validateUsername,
} from './password';

export class EmailAlreadyRegisteredError extends Error {
  constructor() {
    super('An account with this email address already exists.');
    this.name = 'EmailAlreadyRegisteredError';
  }
}

export class UsernameAlreadyTakenError extends Error {
  constructor() {
    super('This username is already taken. Please choose another.');
    this.name = 'UsernameAlreadyTakenError';
  }
}

export interface RegisterIndividualUserInput {
  displayName: string;
  email: string;
  username?: string;
  password: string;
  now?: Date;
}

export interface RegisteredUserResult {
  actor: ActorContext;
  displayName: string;
  email: string;
  username: string;
  credentialVersion: number;
}

export function buildPersonalWorkspaceName(displayName: string): string {
  const trimmed = displayName.trim().slice(0, 120) || 'My';
  return `${trimmed}'s Workspace`.slice(0, 160);
}

export function buildPersonalWorkspaceSlug(userId: string): string {
  const cleanId = userId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 16);
  const suffix = randomBytes(3).toString('hex');
  return `personal-${cleanId}-${suffix}`.slice(0, 80);
}

export async function registerIndividualUser(
  input: RegisterIndividualUserInput,
  database: MarcomDatabase = getDatabase(),
): Promise<RegisteredUserResult> {
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > 160) {
    throw new Error('Display name must be between 1 and 160 characters.');
  }

  const emailNormalized = validateEmail(input.email);
  const explicitUsername = input.username?.trim()
    ? validateUsername(input.username)
    : null;
  const passwordHash = await hashUserPassword(input.password);
  const now = input.now ?? new Date();

  const userId = randomUUID();
  const workspaceId = randomUUID();
  const membershipId = randomUUID();
  const workspaceName = buildPersonalWorkspaceName(displayName);
  const workspaceSlug = buildPersonalWorkspaceSlug(userId);

  return database.transaction(async (transaction) => {
    const [existingEmail] = await transaction
      .select({ id: users.id })
      .from(users)
      .where(eq(users.emailNormalized, emailNormalized))
      .limit(1);

    if (existingEmail) {
      throw new EmailAlreadyRegisteredError();
    }

    let resolvedUsername = explicitUsername ?? deriveUsernameCandidate(emailNormalized);

    const [existingUsername] = await transaction
      .select({ id: users.id })
      .from(users)
      .where(eq(users.usernameNormalized, resolvedUsername))
      .limit(1);

    if (existingUsername) {
      if (explicitUsername) {
        throw new UsernameAlreadyTakenError();
      }
      resolvedUsername = `${resolvedUsername.slice(0, 48)}-${randomBytes(3).toString('hex')}`;
    }

    await transaction.insert(users).values({
      id: userId,
      email: input.email.trim(),
      emailNormalized,
      displayName,
      authMethod: 'password',
      usernameNormalized: resolvedUsername,
      passwordHash,
      credentialVersion: 1,
      passwordChangedAt: now,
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
      action: 'auth.user_registered',
      subjectType: 'user',
      subjectId: userId,
      safeDiff: {
        username: resolvedUsername,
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
      username: resolvedUsername,
      credentialVersion: 1,
    };
  });
}
