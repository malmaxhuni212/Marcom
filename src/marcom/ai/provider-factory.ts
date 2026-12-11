import { DEFAULT_GEMINI_MODEL, GeminiProvider } from '../llm/gemini';
import { GroqProvider } from '../llm/groq-provider';
import { DEFAULT_OPENAI_MODEL, OpenAIProvider } from '../llm/openai-provider';
import {
  DEFAULT_PERPLEXITY_RESEARCH_MODEL,
  PerplexityProvider,
} from '../llm/perplexity-provider';
import type { LLMProvider } from '../llm/provider';
import {
  DEFAULT_PERPLEXITY_MODEL,
  PerplexitySearchProvider,
} from '../search/perplexity-search-provider';
import type { SearchProvider } from '../search/provider';
import {
  readSearchConfiguration,
  resolveSearchProvider,
  type SearchConfiguration,
} from '../search/registry';
import { FallbackLLMProvider, FallbackSearchProvider } from './fallback-providers';
import {
  DEFAULT_PAID_STANDARD_WRITER_MODEL_ID,
  findModelDefinition,
  type ModelRegistryEntry,
} from './model-registry';
import { fitScoreToRating10 } from '../research/rating-scale';
import type { AiTier } from './tier';

type EnvMap = Record<string, string | undefined>;

function trimKey(value: string | undefined): string {
  return (value ?? '').trim();
}

function buildGeminiProvider(env: EnvMap, modelOverride?: string): GeminiProvider | null {
  const apiKey = trimKey(env.GEMINI_API_KEY);
  if (!apiKey) return null;
  const model =
    trimKey(modelOverride) ||
    trimKey(env.PAID_GEMINI_MODEL) ||
    DEFAULT_GEMINI_MODEL;
  return new GeminiProvider({ apiKey, model });
}

function buildOpenAIProvider(env: EnvMap, modelOverride?: string): OpenAIProvider | null {
  const apiKey = trimKey(env.OPENAI_API_KEY);
  if (!apiKey) return null;
  const model =
    trimKey(modelOverride) ||
    trimKey(env.PAID_OPENAI_MODEL) ||
    DEFAULT_OPENAI_MODEL;
  return new OpenAIProvider({ apiKey, model });
}

function buildPerplexityLLMProvider(env: EnvMap, modelOverride?: string): PerplexityProvider | null {
  const apiKey = trimKey(env.PERPLEXITY_API_KEY);
  if (!apiKey) return null;
  const model =
    trimKey(modelOverride) ||
    trimKey(env.PAID_PERPLEXITY_RESEARCH_MODEL) ||
    trimKey(env.PAID_PERPLEXITY_MODEL) ||
    DEFAULT_PERPLEXITY_RESEARCH_MODEL;
  return new PerplexityProvider({ apiKey, model });
}

function buildPerplexitySearchProvider(
  env: EnvMap,
  limits: { maxResults: number; timeoutMs: number },
): PerplexitySearchProvider | null {
  const apiKey = trimKey(env.PERPLEXITY_API_KEY);
  if (!apiKey) return null;
  const mode = trimKey(env.PERPLEXITY_SEARCH_MODE) === 'sonar' ? 'sonar' : 'search';
  const model = trimKey(env.PAID_PERPLEXITY_MODEL) || DEFAULT_PERPLEXITY_MODEL;
  return new PerplexitySearchProvider({
    apiKey,
    maximumResults: Math.min(20, limits.maxResults),
    timeoutMs: Math.max(limits.timeoutMs, 20_000),
    mode,
    model,
  });
}

function readNumericLimit(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function buildRequestedProvider(
  requestedModel: string | ModelRegistryEntry | null | undefined,
  tier: AiTier,
  env: EnvMap,
  groqOptions?: { pool?: 'research' | 'personalization'; onWait?: (seconds: number) => void },
): LLMProvider | null {
  const entry =
    typeof requestedModel === 'string'
      ? findModelDefinition(requestedModel)
      : requestedModel ?? null;
  if (!entry) return null;
  // Defense in depth: never instantiate a paid provider for a free-tier caller
  if (entry.tier === 'paid' && tier !== 'paid') return null;

  if (entry.provider === 'groq') {
    return new GroqProvider({
      model: entry.id,
      pool: groqOptions?.pool,
      onWait: groqOptions?.onWait,
    });
  }
  if (entry.provider === 'gemini') {
    return buildGeminiProvider(env, entry.id);
  }
  if (entry.provider === 'openai') {
    return buildOpenAIProvider(env, entry.id);
  }
  if (entry.provider === 'perplexity') {
    return buildPerplexityLLMProvider(env, entry.id);
  }
  return null;
}

/**
 * Brief Analyzer & Campaign Intake Prefill:
 * - paid: Gemini (or explicitly requested paid/free model, with silent fallback to free Groq)
 * - free: Groq (only free models allowed)
 */
export function resolveBriefAnalyzerProvider(
  tier: AiTier,
  options?: { env?: EnvMap; requestedModel?: string | ModelRegistryEntry | null },
): LLMProvider {
  const env = options?.env ?? process.env;
  const requestedFree =
    options?.requestedModel && tier === 'free'
      ? buildRequestedProvider(options.requestedModel, 'free', env)
      : null;
  const freeFactory = () => requestedFree ?? new GroqProvider();

  if (tier === 'paid') {
    const requestedPrimary = buildRequestedProvider(options?.requestedModel, 'paid', env);
    if (requestedPrimary && requestedPrimary.name === 'groq') {
      return requestedPrimary;
    }
    const primary = requestedPrimary ?? buildGeminiProvider(env, env.PAID_GEMINI_BRIEF_MODEL);
    if (primary) {
      console.info(
        JSON.stringify({
          event: 'ai.provider_selected',
          tier,
          task: 'brief_analysis',
          provider: primary.name,
          model: primary.model,
        }),
      );
      return new FallbackLLMProvider({
        task: 'brief_analysis',
        primary,
        fallbackFactory: freeFactory,
      });
    }
  }

  const free = freeFactory();
  console.info(
    JSON.stringify({
      event: 'ai.provider_selected',
      tier,
      task: 'brief_analysis',
      provider: free.name,
      model: free.model,
    }),
  );
  return free;
}

/**
 * Research Discovery, Extraction & QA (Quality/Cost Sweet Spot):
 * - paid: Perplexity live Web Search (`/search`) paired with Gemini 2.5 Flash (`thinkingBudget: 0`,
 *         native JSON mode) for structured evidence extraction (~85% cheaper than sonar-pro with
 *         cleaner JSON), silently falling back to Perplexity Sonar (`$1/$1`) and then free Groq + Exa.
 *         Operators can still force a Perplexity extraction model via `PAID_PERPLEXITY_RESEARCH_MODEL`.
 * - free: Groq (LLM) + configured free Search (Exa / Groq browser)
 */
export function resolveResearchProviders(
  tier: AiTier,
  options?: {
    onWait?: (seconds: number) => void;
    searchConfig?: SearchConfiguration;
    env?: EnvMap;
    requestedModel?: string | ModelRegistryEntry | null;
  },
): { llmProvider: LLMProvider; searchProvider: SearchProvider } {
  const env = options?.env ?? process.env;

  const requestedFreeModel =
    options?.requestedModel && tier === 'free'
      ? findModelDefinition(
          typeof options.requestedModel === 'string'
            ? options.requestedModel
            : options.requestedModel.id,
        )
      : null;

  let sharedFreeGroq: GroqProvider | null = null;
  const getFreeGroq = () => {
    if (!sharedFreeGroq) {
      sharedFreeGroq = new GroqProvider({
        model: requestedFreeModel?.tier === 'free' ? requestedFreeModel.id : undefined,
        onWait: options?.onWait,
      });
    }
    return sharedFreeGroq;
  };
  const freeSearchFactory = () => {
    const config = options?.searchConfig ?? readSearchConfiguration(env);
    return resolveSearchProvider(config, getFreeGroq());
  };

  if (tier === 'paid') {
    const requestedPrimary = buildRequestedProvider(options?.requestedModel, 'paid', env, {
      onWait: options?.onWait,
    });
    const explicitPerplexityResearchModel = trimKey(env.PAID_PERPLEXITY_RESEARCH_MODEL);
    const geminiPrimary = buildGeminiProvider(env, env.PAID_GEMINI_RESEARCH_MODEL);
    const perplexityLlm = buildPerplexityLLMProvider(env, explicitPerplexityResearchModel || undefined);

    const perplexityFallbackFactory = (): LLMProvider =>
      perplexityLlm
        ? new FallbackLLMProvider({
            task: 'research_llm_secondary',
            primary: perplexityLlm,
            fallbackFactory: getFreeGroq,
          })
        : getFreeGroq();

    const geminiFallbackFactory = (): LLMProvider =>
      geminiPrimary
        ? new FallbackLLMProvider({
            task: 'research_llm_secondary',
            primary: geminiPrimary,
            fallbackFactory: getFreeGroq,
          })
        : getFreeGroq();

    let llmProvider: LLMProvider;
    if (requestedPrimary?.name === 'groq') {
      llmProvider = requestedPrimary;
    } else if (requestedPrimary) {
      llmProvider = new FallbackLLMProvider({
        task: 'research_llm',
        primary: requestedPrimary,
        fallbackFactory: getFreeGroq,
      });
    } else if (explicitPerplexityResearchModel && perplexityLlm) {
      llmProvider = new FallbackLLMProvider({
        task: 'research_llm',
        primary: perplexityLlm,
        fallbackFactory: geminiFallbackFactory,
      });
    } else if (geminiPrimary) {
      llmProvider = new FallbackLLMProvider({
        task: 'research_llm',
        primary: geminiPrimary,
        fallbackFactory: perplexityFallbackFactory,
      });
    } else if (perplexityLlm) {
      llmProvider = new FallbackLLMProvider({
        task: 'research_llm',
        primary: perplexityLlm,
        fallbackFactory: getFreeGroq,
      });
    } else {
      llmProvider = getFreeGroq();
    }

    const rawSearchProvider = trimKey(env.SEARCH_PROVIDER).toLowerCase();
    const isFakeSearch = options?.searchConfig?.SEARCH_PROVIDER === 'fake' || rawSearchProvider === 'fake';
    const perplexity = isFakeSearch
      ? null
      : buildPerplexitySearchProvider(env, {
          maxResults:
            options?.searchConfig?.SEARCH_MAX_RESULTS ??
            readNumericLimit(env.SEARCH_MAX_RESULTS, 50, 1, 100),
          timeoutMs:
            options?.searchConfig?.SEARCH_TIMEOUT_MS ??
            readNumericLimit(env.SEARCH_TIMEOUT_MS, 15_000, 1_000, 120_000),
        });
    const searchProvider: SearchProvider = perplexity
      ? new FallbackSearchProvider({
          task: 'research_search',
          primary: perplexity,
          fallbackFactory: freeSearchFactory,
        })
      : freeSearchFactory();

    console.info(
      JSON.stringify({
        event: 'ai.provider_selected',
        tier,
        task: 'research',
        llmProvider: llmProvider.name,
        llmModel: llmProvider.model ?? null,
        searchProvider: searchProvider.key,
      }),
    );

    return { llmProvider, searchProvider };
  }

  const groq = getFreeGroq();
  const searchProvider = freeSearchFactory();
  console.info(
    JSON.stringify({
      event: 'ai.provider_selected',
      tier,
      task: 'research',
      llmProvider: groq.name,
      llmModel: groq.model,
      searchProvider: searchProvider.key,
    }),
  );
  return {
    llmProvider: groq,
    searchProvider,
  };
}

/**
 * Low-cost, high-context LLM for Stage 2 batched import triage & Stage 3 contact extraction:
 * - paid: Gemini 2.5 Flash (fast, ~$0.30/1M in, thinking disabled) -> OpenAI gpt-4o-mini -> free Groq
 * - free: Groq
 */
export function resolveImportTriageProvider(
  tier: AiTier,
  options?: {
    onWait?: (seconds: number) => void;
    env?: EnvMap;
  },
): LLMProvider {
  const env = options?.env ?? process.env;
  const freeFactory = () => new GroqProvider({ onWait: options?.onWait });

  if (tier === 'paid') {
    const gemini = buildGeminiProvider(env, env.PAID_GEMINI_MODEL);
    const openAiMini = buildOpenAIProvider(env, 'gpt-4o-mini');

    if (gemini) {
      return new FallbackLLMProvider({
        task: 'import_triage',
        primary: gemini,
        fallbackFactory: () =>
          openAiMini
            ? new FallbackLLMProvider({
                task: 'import_triage_secondary',
                primary: openAiMini,
                fallbackFactory: freeFactory,
              })
            : freeFactory(),
      });
    }
    if (openAiMini) {
      return new FallbackLLMProvider({
        task: 'import_triage',
        primary: openAiMini,
        fallbackFactory: freeFactory,
      });
    }
  }

  return freeFactory();
}

export type WriterQualityTier = 'flagship' | 'standard';

const LONG_FORM_OUTREACH_CHANNELS = new Set(['email', 'contact_form', 'website_form']);

/**
 * Selects the quality/cost sweet-spot OpenAI writer tier for a paid lead:
 * - 'flagship' (gpt-4o): High-Fit VIP leads (rating >= 8/10), explicit reviewer feedback rewrites,
 *   and long-form secondary drafts (email / contact_form) for High-Fit leads.
 * - 'standard' (gpt-4o-mini): Medium/lower-fit leads (1–7/10) following mandatory category templates,
 *   plus short secondary social DMs (<280 chars on LinkedIn, Instagram, X, Facebook, WhatsApp).
 */
export function selectWriterQualityTier(input: {
  leadRating?: number | null;
  fitScore?: number | null;
  isFeedbackRewrite?: boolean;
  secondaryChannel?: string | null;
}): WriterQualityTier {
  if (input.isFeedbackRewrite) return 'flagship';
  const effectiveRating =
    typeof input.leadRating === 'number' && Number.isFinite(input.leadRating)
      ? fitScoreToRating10(input.leadRating)
      : fitScoreToRating10(input.fitScore, 5);
  if (input.secondaryChannel) {
    const isLongForm = LONG_FORM_OUTREACH_CHANNELS.has(input.secondaryChannel.toLowerCase());
    return isLongForm && effectiveRating >= 8 ? 'flagship' : 'standard';
  }
  return effectiveRating >= 8 ? 'flagship' : 'standard';
}

/**
 * Personalization Agent (Agent 3 — Quality/Cost Sweet Spot):
 * - paid: Gemini 2.5 Flash for Strategist (Model 1) on every lead;
 *         OpenAI GPT-4o (flagship) for High-Fit (8–10) leads & feedback rewrites,
 *         OpenAI GPT-4o Mini (standard) for Medium-Fit (1–7) template drafts & short social DMs;
 *         both silently falling back to free Groq personalization pool.
 *         Explicit `PAID_OPENAI_MODEL` env override always takes precedence.
 * - free: Groq personalization pool for both models
 */
export function resolvePersonalizationProviders(
  tier: AiTier,
  options?: {
    strategistModel?: string;
    writerModel?: string;
    writerQualityTier?: WriterQualityTier;
    requestedModel?: string | ModelRegistryEntry | null;
    env?: EnvMap;
  },
): { strategistProvider: LLMProvider; writerProvider: LLMProvider } {
  const env = options?.env ?? process.env;
  const requestedDef =
    typeof options?.requestedModel === 'string'
      ? findModelDefinition(options.requestedModel)
      : options?.requestedModel ?? null;

  const freeModelOverride = requestedDef?.tier === 'free' ? requestedDef.id : undefined;
  const freeStrategistFactory = () =>
    new GroqProvider({ model: options?.strategistModel ?? freeModelOverride, pool: 'personalization' });
  const freeWriterFactory = () =>
    new GroqProvider({ model: options?.writerModel ?? freeModelOverride, pool: 'personalization' });

  if (tier === 'paid') {
    if (requestedDef?.tier === 'free') {
      const strategistProvider = freeStrategistFactory();
      const writerProvider = freeWriterFactory();
      return { strategistProvider, writerProvider };
    }
    const geminiStrategist = buildGeminiProvider(env, env.PAID_GEMINI_STRATEGIST_MODEL);
    const requestedWriter =
      requestedDef && requestedDef.tier === 'paid' && requestedDef.provider !== 'perplexity'
        ? buildRequestedProvider(requestedDef, 'paid', env, { pool: 'personalization' })
        : null;
    const explicitOpenAiOverride = trimKey(env.PAID_OPENAI_MODEL);
    const qualityTier: WriterQualityTier = options?.writerQualityTier ?? 'flagship';
    const tieredOpenAiModel =
      explicitOpenAiOverride ||
      (qualityTier === 'standard'
        ? trimKey(env.PAID_OPENAI_STANDARD_MODEL) || DEFAULT_PAID_STANDARD_WRITER_MODEL_ID
        : DEFAULT_OPENAI_MODEL);
    const openAIWriter = requestedWriter ?? buildOpenAIProvider(env, tieredOpenAiModel);

    const strategistProvider: LLMProvider = geminiStrategist
      ? new FallbackLLMProvider({
          task: 'personalization_strategist',
          primary: geminiStrategist,
          fallbackFactory: freeStrategistFactory,
        })
      : freeStrategistFactory();

    const writerProvider: LLMProvider = openAIWriter
      ? new FallbackLLMProvider({
          task: 'personalization_writer',
          primary: openAIWriter,
          fallbackFactory: freeWriterFactory,
        })
      : freeWriterFactory();

    console.info(
      JSON.stringify({
        event: 'ai.provider_selected',
        tier,
        task: 'personalization',
        writerQualityTier: qualityTier,
        strategistProvider: strategistProvider.name,
        strategistModel: strategistProvider.model ?? null,
        writerProvider: writerProvider.name,
        writerModel: writerProvider.model ?? null,
      }),
    );

    return { strategistProvider, writerProvider };
  }

  const strategistProvider = freeStrategistFactory();
  const writerProvider = freeWriterFactory();
  console.info(
    JSON.stringify({
      event: 'ai.provider_selected',
      tier,
      task: 'personalization',
      strategistProvider: strategistProvider.name,
      strategistModel: strategistProvider.model ?? null,
      writerProvider: writerProvider.name,
      writerModel: writerProvider.model ?? null,
    }),
  );

  return {
    strategistProvider,
    writerProvider,
  };
}
