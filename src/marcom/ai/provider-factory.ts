import { DEFAULT_GEMINI_MODEL, GeminiProvider } from '../llm/gemini';
import { GroqProvider } from '../llm/groq-provider';
import { DEFAULT_OPENAI_MODEL, OpenAIProvider } from '../llm/openai-provider';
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

/**
 * Brief Analyzer & Campaign Intake Prefill:
 * - paid: Gemini (with silent fallback to free Groq)
 * - free: Groq
 */
export function resolveBriefAnalyzerProvider(
  tier: AiTier,
  options?: { env?: EnvMap },
): LLMProvider {
  const env = options?.env ?? process.env;
  const freeFactory = () => new GroqProvider();

  if (tier === 'paid') {
    const gemini = buildGeminiProvider(env, env.PAID_GEMINI_BRIEF_MODEL);
    if (gemini) {
      console.info(
        JSON.stringify({
          event: 'ai.provider_selected',
          tier,
          task: 'brief_analysis',
          provider: gemini.name,
          model: gemini.model,
        }),
      );
      return new FallbackLLMProvider({
        task: 'brief_analysis',
        primary: gemini,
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
 * Research Discovery, Extraction & QA:
 * - paid: Gemini (LLM) + Perplexity (Search), each silently falling back to free Groq + free Search
 * - free: Groq (LLM) + configured free Search (Exa / Groq browser)
 */
export function resolveResearchProviders(
  tier: AiTier,
  options?: {
    onWait?: (seconds: number) => void;
    searchConfig?: SearchConfiguration;
    env?: EnvMap;
  },
): { llmProvider: LLMProvider; searchProvider: SearchProvider } {
  const env = options?.env ?? process.env;

  let sharedFreeGroq: GroqProvider | null = null;
  const getFreeGroq = () => {
    if (!sharedFreeGroq) {
      sharedFreeGroq = new GroqProvider({ onWait: options?.onWait });
    }
    return sharedFreeGroq;
  };
  const freeSearchFactory = () => {
    const config = options?.searchConfig ?? readSearchConfiguration(env);
    return resolveSearchProvider(config, getFreeGroq());
  };

  if (tier === 'paid') {
    const gemini = buildGeminiProvider(env, env.PAID_GEMINI_RESEARCH_MODEL);
    const llmProvider: LLMProvider = gemini
      ? new FallbackLLMProvider({
          task: 'research_llm',
          primary: gemini,
          fallbackFactory: getFreeGroq,
        })
      : getFreeGroq();

    const rawSearchProvider = trimKey(env.SEARCH_PROVIDER).toLowerCase();
    const isFakeSearch = options?.searchConfig?.SEARCH_PROVIDER === 'fake' || rawSearchProvider === 'fake';
    const perplexity = isFakeSearch
      ? null
      : buildPerplexitySearchProvider(env, {
          maxResults:
            options?.searchConfig?.SEARCH_MAX_RESULTS ??
            readNumericLimit(env.SEARCH_MAX_RESULTS, 25, 1, 100),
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
 * Personalization Agent (Agent 3):
 * - paid: Gemini for Strategist (Model 1), OpenAI for Copywriter / Drafting Outreach (Model 2),
 *         both silently falling back to free Groq personalization pool
 * - free: Groq personalization pool for both models
 */
export function resolvePersonalizationProviders(
  tier: AiTier,
  options?: {
    strategistModel?: string;
    writerModel?: string;
    env?: EnvMap;
  },
): { strategistProvider: LLMProvider; writerProvider: LLMProvider } {
  const env = options?.env ?? process.env;
  const freeStrategistFactory = () =>
    new GroqProvider({ model: options?.strategistModel, pool: 'personalization' });
  const freeWriterFactory = () =>
    new GroqProvider({ model: options?.writerModel, pool: 'personalization' });

  if (tier === 'paid') {
    const geminiStrategist = buildGeminiProvider(env, env.PAID_GEMINI_STRATEGIST_MODEL);
    const openAIWriter = buildOpenAIProvider(env, env.PAID_OPENAI_MODEL);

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
