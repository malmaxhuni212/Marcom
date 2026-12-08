import { eq } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import { isDatabaseConfigured } from '@/db/env';
import { LOCAL_USER_ID, type ActorContext } from '@/db/local-actor';
import { users } from '@/db/schema';
import {
  validateRequestedModelAccess,
  type ModelRegistryEntry,
  type ModelTier,
} from './model-registry';

export type AiTier = ModelTier;

export interface UserAiEntitlement {
  isAdmin: boolean;
  canUsePaidModels: boolean;
  tier: AiTier;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parsePaidAllowlistEmails(raw: string | undefined): Set<string> {
  if (!raw || !raw.trim()) return new Set();
  const entries = raw
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.includes('@'));
  return new Set(entries);
}

export function resolvePilotAdminEmail(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.PILOT_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
  return raw.includes('@') ? raw : null;
}

export function isSharedPilotEmail(emailNormalized: string | null | undefined): boolean {
  if (!emailNormalized) return false;
  const lower = emailNormalized.trim().toLowerCase();
  return lower === 'local-pilot@invalid.local' || /^shared-pilot-[0-9a-f-]+@invalid\.local$/i.test(lower);
}

/**
 * Resolves full server-side AI entitlement (`isAdmin`, `canUsePaidModels`, `tier`)
 * for the authenticated actor.
 *
 * Security invariants:
 * - Computed 100% server-side from PostgreSQL `users` + non-self-assignable env fallbacks.
 * - Never trusts browser headers or request body flags.
 * - Guest mode ALWAYS resolves to `{ isAdmin: false, canUsePaidModels: false, tier: 'free' }`.
 * - MARCOM Shared Pilot account (`shared-pilot-*@invalid.local` / `LOCAL_USER_ID`) and
 *   optional `PILOT_ADMIN_EMAIL` resolve to system admin (`isAdmin: true, canUsePaidModels: true`).
 * - Registered users default to `can_use_paid_models = false` and only gain paid access
 *   when explicitly approved by an admin (`users.can_use_paid_models = true`) or listed
 *   in `PAID_AI_ALLOWLIST_EMAILS`.
 */
export async function resolveUserAiEntitlement(input: {
  isGuest?: boolean;
  actor?: ActorContext | null;
  userEmail?: string | null;
  database?: MarcomDatabase;
  env?: Record<string, string | undefined>;
}): Promise<UserAiEntitlement> {
  if (input.isGuest || !input.actor) {
    return { isAdmin: false, canUsePaidModels: false, tier: 'free' };
  }

  const env = input.env ?? process.env;
  const pilotAdminEmail = resolvePilotAdminEmail(env);
  const allowlist = parsePaidAllowlistEmails(env.PAID_AI_ALLOWLIST_EMAILS);

  // Local pilot actor (development mode) is the system pilot admin
  if (input.actor.userId === LOCAL_USER_ID) {
    return { isAdmin: true, canUsePaidModels: true, tier: 'paid' };
  }

  const directEmail = input.userEmail?.trim().toLowerCase();
  if (directEmail) {
    const isAdmin =
      isSharedPilotEmail(directEmail) || (pilotAdminEmail !== null && directEmail === pilotAdminEmail);
    const canUsePaidModels = isAdmin || allowlist.has(directEmail);
    if (canUsePaidModels || (!input.database && !isDatabaseConfigured())) {
      return {
        isAdmin,
        canUsePaidModels,
        tier: canUsePaidModels ? 'paid' : 'free',
      };
    }
  }

  if (!UUID_REGEX.test(input.actor.userId)) {
    return { isAdmin: false, canUsePaidModels: false, tier: 'free' };
  }

  if (!input.database && !isDatabaseConfigured()) {
    return { isAdmin: false, canUsePaidModels: false, tier: 'free' };
  }

  try {
    const db = input.database ?? getDatabase();
    const [row] = await db
      .select({
        emailNormalized: users.emailNormalized,
        status: users.status,
        isAdmin: users.isAdmin,
        canUsePaidModels: users.canUsePaidModels,
      })
      .from(users)
      .where(eq(users.id, input.actor.userId))
      .limit(1);

    if (!row || row.status !== 'active') {
      return { isAdmin: false, canUsePaidModels: false, tier: 'free' };
    }

    const email = row.emailNormalized.toLowerCase();
    const isAdmin =
      Boolean(row.isAdmin) ||
      isSharedPilotEmail(email) ||
      (pilotAdminEmail !== null && email === pilotAdminEmail);
    const canUsePaidModels = isAdmin || Boolean(row.canUsePaidModels) || allowlist.has(email);

    return {
      isAdmin,
      canUsePaidModels,
      tier: canUsePaidModels ? 'paid' : 'free',
    };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'ai.entitlement_lookup_failed',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    return { isAdmin: false, canUsePaidModels: false, tier: 'free' };
  }
}

export async function resolveAiTierForActor(input: {
  isGuest?: boolean;
  actor?: ActorContext | null;
  userEmail?: string | null;
  database?: MarcomDatabase;
  env?: Record<string, string | undefined>;
}): Promise<AiTier> {
  const entitlement = await resolveUserAiEntitlement(input);
  return entitlement.tier;
}

export type EnforceModelAccessResult =
  | {
      ok: true;
      entitlement: UserAiEntitlement;
      effectiveTier: AiTier;
      requestedModel: ModelRegistryEntry | null;
    }
  | {
      ok: false;
      status: 403;
      error: string;
      response: Response;
    };

/**
 * Server-side gate called on every LLM-invoking API route.
 * Rejects unauthorized requests for paid models with HTTP 403 Forbidden.
 * Uses the standard Web Response API (not next/server) so this module stays
 * safe to bundle into standalone ESM Netlify background functions.
 */
export async function enforceRequestedModelAccess(input: {
  isGuest?: boolean;
  actor?: ActorContext | null;
  userEmail?: string | null;
  requestedModel?: string | null;
  requestedTier?: AiTier | null;
  database?: MarcomDatabase;
  env?: Record<string, string | undefined>;
}): Promise<EnforceModelAccessResult> {
  const entitlement = await resolveUserAiEntitlement(input);
  const verdict = validateRequestedModelAccess({
    requestedModel: input.requestedModel,
    requestedTier: input.requestedTier,
    canUsePaidModels: entitlement.canUsePaidModels,
  });

  if (!verdict.ok) {
    return {
      ok: false,
      status: 403,
      error: verdict.error,
      response: Response.json(
        {
          error: verdict.error,
          code: 'paid_model_forbidden',
        },
        { status: 403 },
      ),
    };
  }

  return {
    ok: true,
    entitlement,
    effectiveTier: verdict.effectiveTier,
    requestedModel: verdict.model,
  };
}
