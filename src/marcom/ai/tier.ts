import { eq } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '@/db/client';
import { isDatabaseConfigured } from '@/db/env';
import { LOCAL_WORKSPACE_ID, type ActorContext } from '@/db/local-actor';
import { users } from '@/db/schema';

export type AiTier = 'paid' | 'free';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parsePaidAllowlistEmails(raw: string | undefined): Set<string> {
  if (!raw || !raw.trim()) return new Set();
  const entries = raw
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.includes('@'));
  return new Set(entries);
}

/**
 * Resolves whether a request/job is entitled to PAID AI models (Gemini / Perplexity / OpenAI)
 * or MUST use FREE AI models (Groq / free search).
 *
 * Security invariants:
 * - Computed 100% server-side; never trusts browser headers or request body fields.
 * - Guest mode ALWAYS resolves to 'free'.
 * - Shared Team Pilot workspace (LOCAL_WORKSPACE_ID) resolves to 'paid'.
 * - Individual accounts listed in PAID_AI_ALLOWLIST_EMAILS resolve to 'paid'.
 * - All other registered accounts resolve to 'free'.
 */
export async function resolveAiTierForActor(input: {
  isGuest?: boolean;
  actor?: ActorContext | null;
  userEmail?: string | null;
  database?: MarcomDatabase;
  env?: Record<string, string | undefined>;
}): Promise<AiTier> {
  if (input.isGuest || !input.actor) {
    return 'free';
  }

  // Shared Team Pilot login always gets paid AI tier
  if (input.actor.workspaceId === LOCAL_WORKSPACE_ID) {
    return 'paid';
  }

  const env = input.env ?? process.env;
  const allowlist = parsePaidAllowlistEmails(env.PAID_AI_ALLOWLIST_EMAILS);
  if (allowlist.size === 0) {
    return 'free';
  }

  const directEmail = input.userEmail?.trim().toLowerCase();
  if (directEmail) {
    return allowlist.has(directEmail) ? 'paid' : 'free';
  }

  if (!UUID_REGEX.test(input.actor.userId)) {
    return 'free';
  }

  if (!input.database && !isDatabaseConfigured()) {
    return 'free';
  }

  try {
    const db = input.database ?? getDatabase();
    const [row] = await db
      .select({ emailNormalized: users.emailNormalized, status: users.status })
      .from(users)
      .where(eq(users.id, input.actor.userId))
      .limit(1);

    if (row && row.status === 'active' && allowlist.has(row.emailNormalized.toLowerCase())) {
      return 'paid';
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'ai.tier_allowlist_lookup_failed',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
  }

  return 'free';
}
