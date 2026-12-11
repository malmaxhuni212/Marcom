/**
 * Central LLM & Search Model Registry with explicit free/paid tier metadata.
 *
 * Used by both frontend model selectors and backend 403 entitlement enforcement
 * so unauthorized users can never select or invoke paid models.
 */

export type ModelTier = 'free' | 'paid';
export type ModelProviderKind = 'groq' | 'gemini' | 'openai' | 'perplexity';
export type ModelTaskKind = 'brief' | 'research' | 'personalization';

export interface ModelRegistryEntry {
  readonly id: string;
  readonly provider: ModelProviderKind;
  readonly label: string;
  readonly description: string;
  readonly tier: ModelTier;
  readonly tasks: readonly ModelTaskKind[];
}

export const DEFAULT_FREE_MODEL_ID = 'openai/gpt-oss-20b';
export const DEFAULT_PAID_BRIEF_MODEL_ID = 'gemini-2.5-flash';
export const DEFAULT_PAID_RESEARCH_MODEL_ID = 'gemini-2.5-flash';
export const DEFAULT_PAID_WRITER_MODEL_ID = 'gpt-4o';
export const DEFAULT_PAID_STANDARD_WRITER_MODEL_ID = 'gpt-4o-mini';

export const MODEL_REGISTRY: readonly ModelRegistryEntry[] = [
  {
    id: 'openai/gpt-oss-20b',
    provider: 'groq',
    label: 'Groq GPT-OSS 20B (Free)',
    description: 'Fast free-tier model for brief analysis, research extraction, and outreach drafts.',
    tier: 'free',
    tasks: ['brief', 'research', 'personalization'],
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'groq',
    label: 'Groq Llama 3.3 70B (Free)',
    description: 'High-capability free-tier Groq model for research and outreach copy.',
    tier: 'free',
    tasks: ['brief', 'research', 'personalization'],
  },
  {
    id: 'gemini-2.5-flash',
    provider: 'gemini',
    label: 'Google Gemini 2.5 Flash',
    description: 'Paid high-context model for brief synthesis, structured research extraction, CSV triage, and outreach strategy.',
    tier: 'paid',
    tasks: ['brief', 'research', 'personalization'],
  },
  {
    id: 'gpt-4o-mini',
    provider: 'openai',
    label: 'OpenAI GPT-4o Mini',
    description: 'Paid fast OpenAI model for standard template-aligned outreach (5–7 leads) and short social DMs.',
    tier: 'paid',
    tasks: ['brief', 'research', 'personalization'],
  },
  {
    id: 'gpt-4o',
    provider: 'openai',
    label: 'OpenAI GPT-4o',
    description: 'Paid flagship OpenAI model reserved for High-Fit (8–10) outreach copywriting and human feedback rewrites.',
    tier: 'paid',
    tasks: ['brief', 'research', 'personalization'],
  },
  {
    id: 'sonar-pro',
    provider: 'perplexity',
    label: 'Perplexity Sonar Pro',
    description: 'Optional premium Perplexity model available via override for intensive research extraction.',
    tier: 'paid',
    tasks: ['research'],
  },
  {
    id: 'sonar',
    provider: 'perplexity',
    label: 'Perplexity Sonar & Search',
    description: 'Paid live web search engine and secondary research model for fresh prospect discovery and citations.',
    tier: 'paid',
    tasks: ['research'],
  },
] as const;

const REGISTRY_BY_ID = new Map<string, ModelRegistryEntry>(
  MODEL_REGISTRY.map((entry) => [entry.id.toLowerCase(), entry]),
);

export function findModelDefinition(modelId: string | null | undefined): ModelRegistryEntry | null {
  if (!modelId || !modelId.trim()) return null;
  return REGISTRY_BY_ID.get(modelId.trim().toLowerCase()) ?? null;
}

/**
 * Classifies any model ID as 'free' or 'paid'.
 * Unknown model IDs default to 'paid' (fail-closed) unless explicitly listed as free.
 */
export function resolveModelTier(modelId: string | null | undefined): ModelTier {
  if (!modelId || !modelId.trim()) return 'free';
  const exact = findModelDefinition(modelId);
  if (exact) return exact.tier;
  const lower = modelId.trim().toLowerCase();
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('gemini-') ||
    lower.startsWith('claude-') ||
    lower.startsWith('sonar')
  ) {
    return 'paid';
  }
  return 'paid';
}

export function isPaidModelId(modelId: string | null | undefined): boolean {
  return resolveModelTier(modelId) === 'paid';
}

export function getDefaultModelForTier(tier: ModelTier, task: ModelTaskKind = 'personalization'): string {
  if (tier === 'free') return DEFAULT_FREE_MODEL_ID;
  if (task === 'brief') return DEFAULT_PAID_BRIEF_MODEL_ID;
  if (task === 'research') return DEFAULT_PAID_RESEARCH_MODEL_ID;
  return DEFAULT_PAID_WRITER_MODEL_ID;
}

export function listModelsForTask(task?: ModelTaskKind): ModelRegistryEntry[] {
  if (!task) return [...MODEL_REGISTRY];
  return MODEL_REGISTRY.filter((entry) => entry.tasks.includes(task));
}

export function validateRequestedModelAccess(input: {
  requestedModel?: string | null;
  requestedTier?: ModelTier | null;
  canUsePaidModels: boolean;
}): { ok: true; effectiveTier: ModelTier; model: ModelRegistryEntry | null } | { ok: false; status: 403; error: string } {
  const modelId = input.requestedModel?.trim() || null;
  const model = modelId ? findModelDefinition(modelId) : null;

  if (input.requestedTier === 'paid' && !input.canUsePaidModels) {
    return {
      ok: false,
      status: 403,
      error: 'Paid AI models require admin approval. Switch to a free model or contact your administrator.',
    };
  }

  if (modelId && isPaidModelId(modelId) && !input.canUsePaidModels) {
    return {
      ok: false,
      status: 403,
      error: `Model "${model?.label ?? modelId}" is a paid model and requires admin approval.`,
    };
  }

  if (input.requestedTier === 'free') {
    return { ok: true, effectiveTier: 'free', model: model && model.tier === 'free' ? model : null };
  }

  if (model) {
    return {
      ok: true,
      effectiveTier: model.tier,
      model,
    };
  }

  return {
    ok: true,
    effectiveTier: input.canUsePaidModels ? 'paid' : 'free',
    model: null,
  };
}
