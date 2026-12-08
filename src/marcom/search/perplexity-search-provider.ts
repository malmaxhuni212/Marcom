import { z } from 'zod';
import { SearchProviderError } from './errors';
import {
  SearchRequestSchema,
  SearchResponseSchema,
  type SearchCapabilities,
  type SearchContext,
  type SearchProvider,
  type SearchRequest,
  type SearchResponse,
} from './provider';

const PERPLEXITY_SEARCH_URL = 'https://api.perplexity.ai/search';
const PERPLEXITY_CHAT_URL = 'https://api.perplexity.ai/chat/completions';
export const DEFAULT_PERPLEXITY_MODEL = 'sonar';

const PerplexitySearchResultSchema = z.object({
  title: z.string().nullish(),
  url: z.string().min(1),
  snippet: z.string().nullish(),
  date: z.string().nullish(),
  last_updated: z.string().nullish(),
});

const PerplexitySearchApiResponseSchema = z.object({
  id: z.string().nullish(),
  results: z.array(PerplexitySearchResultSchema),
});

const PerplexityChatResponseSchema = z.object({
  id: z.string().nullish(),
  citations: z.array(z.string()).nullish(),
  search_results: z.array(PerplexitySearchResultSchema).nullish(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullish() }).nullish(),
      }),
    )
    .nullish(),
});

export interface PerplexitySearchProviderOptions {
  apiKey: string;
  maximumResults?: number;
  timeoutMs?: number;
  mode?: 'search' | 'sonar';
  model?: string;
  fetchImplementation?: typeof fetch;
}

function normalizeSafeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function mapPerplexityHttpError(status: number): SearchProviderError {
  if (status === 401 || status === 403) {
    return new SearchProviderError('authentication_failed', 'Perplexity API key was rejected.', false);
  }
  if (status === 402) {
    return new SearchProviderError('payment_required', 'Perplexity API balance is insufficient.', false);
  }
  if (status === 429) {
    return new SearchProviderError('rate_limited', 'Perplexity search rate limit was reached.', true);
  }
  if (status === 400 || status === 422) {
    return new SearchProviderError('invalid_request', `Perplexity rejected the search request (${status}).`, false);
  }
  if (status >= 500) {
    return new SearchProviderError('unavailable', `Perplexity search is temporarily unavailable (${status}).`, true);
  }
  return new SearchProviderError('unavailable', `Perplexity search failed with HTTP ${status}.`, true);
}

export class PerplexitySearchProvider implements SearchProvider {
  readonly key = 'perplexity';
  readonly #apiKey: string;
  readonly #maximumResults: number;
  readonly #timeoutMs: number;
  readonly #mode: 'search' | 'sonar';
  readonly #model: string;
  readonly #fetch: typeof fetch;

  constructor(options: PerplexitySearchProviderOptions) {
    this.#apiKey = options.apiKey.trim();
    if (!this.#apiKey) {
      throw new SearchProviderError('configuration_error', 'PERPLEXITY_API_KEY is not set.', false);
    }
    // Perplexity Search API supports up to 20 results per query
    this.#maximumResults = Math.min(20, Math.max(1, options.maximumResults ?? 20));
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#mode = options.mode ?? 'search';
    this.#model = options.model?.trim() || DEFAULT_PERPLEXITY_MODEL;
    this.#fetch = options.fetchImplementation ?? fetch;
  }

  capabilities(): SearchCapabilities {
    return {
      maximumResults: this.#maximumResults,
      supportsDomainFilters: true,
      supportsCategory: false,
    };
  }

  async search(rawRequest: SearchRequest, context: SearchContext = {}): Promise<SearchResponse> {
    const request = SearchRequestSchema.parse(rawRequest);
    const effectiveLimit = Math.min(request.resultLimit, this.#maximumResults);

    if (this.#mode === 'sonar') {
      return this.#searchViaSonar(request, effectiveLimit, context);
    }

    try {
      return await this.#searchViaSearchApi(request, effectiveLimit, context);
    } catch (error) {
      // If the dedicated /search endpoint is unavailable (404/405) or rejects parameters (400/422),
      // fall back to Sonar chat search before failing over to the free search provider.
      if (
        error instanceof SearchProviderError &&
        (error.code === 'invalid_request' ||
          error.message.includes('HTTP 404') ||
          error.message.includes('HTTP 405'))
      ) {
        return this.#searchViaSonar(request, effectiveLimit, context);
      }
      throw error;
    }
  }

  async #searchViaSearchApi(
    request: SearchRequest,
    effectiveLimit: number,
    context: SearchContext,
  ): Promise<SearchResponse> {
    const startedAt = Date.now();
    const domainFilter: string[] = [
      ...request.includeDomains.slice(0, 10),
      ...request.excludeDomains.slice(0, 10).map((d) => (d.startsWith('-') ? d : `-${d}`)),
    ].slice(0, 20);

    const body: Record<string, unknown> = {
      query: request.query,
      max_results: effectiveLimit,
      max_tokens_per_page: 1024,
    };
    if (domainFilter.length > 0) {
      body.search_domain_filter = domainFilter;
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.#fetch(PERPLEXITY_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new SearchProviderError('timeout', 'Perplexity search exceeded its deadline.', true, { cause: error });
      }
      throw new SearchProviderError('unavailable', 'Perplexity search could not be reached.', true, { cause: error });
    }

    if (!response.ok) {
      throw mapPerplexityHttpError(response.status);
    }

    const raw = await response.json().catch((error) => {
      throw new SearchProviderError('invalid_response', 'Perplexity returned invalid JSON.', true, { cause: error });
    });

    const parsed = PerplexitySearchApiResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SearchProviderError('invalid_response', 'Perplexity returned an unexpected search response.', true);
    }

    const warnings: string[] = [];
    const seenUrls = new Set<string>();
    const candidates = [];

    for (let i = 0; i < parsed.data.results.length && candidates.length < effectiveLimit; i++) {
      const item = parsed.data.results[i]!;
      const safeUrl = normalizeSafeHttpUrl(item.url);
      if (!safeUrl) {
        warnings.push('Skipped an unsafe or malformed URL returned by Perplexity.');
        continue;
      }
      if (seenUrls.has(safeUrl)) continue;
      seenUrls.add(safeUrl);

      const snippet = (item.snippet ?? '').trim();
      candidates.push({
        providerResultId: `pplx-${parsed.data.id ?? 's'}-${i + 1}`,
        url: safeUrl,
        title: (item.title ?? '').trim() || safeUrl,
        author: null,
        publishedAt: item.date ?? item.last_updated ?? null,
        text: snippet.slice(0, 12_000),
        highlights: snippet ? [snippet.slice(0, 800)] : [],
        score: null,
      });
    }

    return SearchResponseSchema.parse({
      providerKey: this.key,
      providerRequestId: parsed.data.id ?? response.headers.get('x-request-id') ?? null,
      query: request.query,
      candidates,
      latencyMs: Date.now() - startedAt,
      usage: { requests: 1, estimatedCostUsd: null },
      warnings,
    });
  }

  async #searchViaSonar(
    request: SearchRequest,
    effectiveLimit: number,
    context: SearchContext,
  ): Promise<SearchResponse> {
    const startedAt = Date.now();
    const domainFilter: string[] = [
      ...request.includeDomains.slice(0, 10),
      ...request.excludeDomains.slice(0, 10).map((d) => (d.startsWith('-') ? d : `-${d}`)),
    ].slice(0, 20);

    const body: Record<string, unknown> = {
      model: this.#model,
      messages: [
        {
          role: 'system',
          content:
            'Search the public web and return concise factual notes grounded strictly in the search results.',
        },
        {
          role: 'user',
          content: `${request.query}\nFind up to ${effectiveLimit} relevant public web sources.`,
        },
      ],
      max_tokens: 1200,
      temperature: 0.1,
    };
    if (domainFilter.length > 0) {
      body.search_domain_filter = domainFilter;
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.#fetch(PERPLEXITY_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new SearchProviderError('timeout', 'Perplexity Sonar search exceeded its deadline.', true, { cause: error });
      }
      throw new SearchProviderError('unavailable', 'Perplexity Sonar search could not be reached.', true, { cause: error });
    }

    if (!response.ok) {
      throw mapPerplexityHttpError(response.status);
    }

    const raw = await response.json().catch((error) => {
      throw new SearchProviderError('invalid_response', 'Perplexity Sonar returned invalid JSON.', true, { cause: error });
    });

    const parsed = PerplexityChatResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SearchProviderError('invalid_response', 'Perplexity Sonar returned an unexpected response.', true);
    }

    const summaryText = (parsed.data.choices?.[0]?.message?.content ?? '').trim();
    const rawItems =
      parsed.data.search_results && parsed.data.search_results.length > 0
        ? parsed.data.search_results
        : (parsed.data.citations ?? []).map((url) => ({
            url,
            title: url,
            snippet: summaryText,
            date: null,
            last_updated: null,
          }));

    const warnings: string[] = [];
    const seenUrls = new Set<string>();
    const candidates = [];

    for (let i = 0; i < rawItems.length && candidates.length < effectiveLimit; i++) {
      const item = rawItems[i]!;
      const safeUrl = normalizeSafeHttpUrl(item.url);
      if (!safeUrl) {
        warnings.push('Skipped an unsafe or malformed URL returned by Perplexity Sonar.');
        continue;
      }
      if (seenUrls.has(safeUrl)) continue;
      seenUrls.add(safeUrl);

      const snippet = (item.snippet ?? summaryText).trim();
      candidates.push({
        providerResultId: `pplx-sonar-${parsed.data.id ?? 's'}-${i + 1}`,
        url: safeUrl,
        title: (item.title ?? '').trim() || safeUrl,
        author: null,
        publishedAt: item.date ?? item.last_updated ?? null,
        text: snippet.slice(0, 12_000),
        highlights: snippet ? [snippet.slice(0, 800)] : [],
        score: null,
      });
    }

    return SearchResponseSchema.parse({
      providerKey: this.key,
      providerRequestId: parsed.data.id ?? response.headers.get('x-request-id') ?? null,
      query: request.query,
      candidates,
      latencyMs: Date.now() - startedAt,
      usage: { requests: 1, estimatedCostUsd: null },
      warnings,
    });
  }
}
