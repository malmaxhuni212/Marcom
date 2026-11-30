import type { LLMProvider, LLMRequest } from '../llm/provider';
import type {
  SearchCapabilities,
  SearchContext,
  SearchProvider,
  SearchRequest,
  SearchResponse,
} from '../search/provider';

type CompleteWithOpts = (request: LLMRequest, opts?: Record<string, unknown>) => Promise<string>;

export class FallbackLLMProvider implements LLMProvider {
  readonly #primary: LLMProvider;
  readonly #fallbackFactory: () => LLMProvider;
  readonly #task: string;
  #fallbackInstance: LLMProvider | null = null;
  #usedFallback = false;

  constructor(options: {
    task: string;
    primary: LLMProvider;
    fallbackFactory: () => LLMProvider;
  }) {
    this.#task = options.task;
    this.#primary = options.primary;
    this.#fallbackFactory = options.fallbackFactory;
  }

  get name(): string {
    return this.#usedFallback && this.#fallbackInstance
      ? this.#fallbackInstance.name
      : this.#primary.name;
  }

  get model(): string | undefined {
    return this.#usedFallback && this.#fallbackInstance
      ? this.#fallbackInstance.model
      : this.#primary.model;
  }

  #getFallback(): LLMProvider {
    if (!this.#fallbackInstance) {
      this.#fallbackInstance = this.#fallbackFactory();
    }
    return this.#fallbackInstance;
  }

  async complete(request: LLMRequest, opts?: Record<string, unknown>): Promise<string> {
    try {
      return await (this.#primary.complete as CompleteWithOpts)(request, opts);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'ai.paid_llm_fallback_to_free',
          task: this.#task,
          primaryProvider: this.#primary.name,
          primaryModel: this.#primary.model ?? null,
          errorType: error instanceof Error ? error.name : 'UnknownError',
          statusHint:
            error instanceof Error
              ? error.message.match(/\((\d{3})\)/)?.[1] ?? null
              : null,
        }),
      );
      this.#usedFallback = true;
      const fallback = this.#getFallback();
      return (fallback.complete as CompleteWithOpts)(request, opts);
    }
  }
}

export class FallbackSearchProvider implements SearchProvider {
  readonly #primary: SearchProvider;
  readonly #fallbackFactory: () => SearchProvider;
  readonly #task: string;
  #fallbackInstance: SearchProvider | null = null;
  #usedFallback = false;

  constructor(options: {
    task: string;
    primary: SearchProvider;
    fallbackFactory: () => SearchProvider;
  }) {
    this.#task = options.task;
    this.#primary = options.primary;
    this.#fallbackFactory = options.fallbackFactory;
  }

  get key(): string {
    return this.#usedFallback && this.#fallbackInstance
      ? this.#fallbackInstance.key
      : this.#primary.key;
  }

  #getFallback(): SearchProvider {
    if (!this.#fallbackInstance) {
      this.#fallbackInstance = this.#fallbackFactory();
    }
    return this.#fallbackInstance;
  }

  capabilities(): SearchCapabilities {
    const primaryCaps = this.#primary.capabilities();
    return {
      maximumResults: Math.min(primaryCaps.maximumResults, 20),
      supportsDomainFilters: primaryCaps.supportsDomainFilters,
      supportsCategory: primaryCaps.supportsCategory,
    };
  }

  async search(request: SearchRequest, context?: SearchContext): Promise<SearchResponse> {
    try {
      return await this.#primary.search(request, context);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'ai.paid_search_fallback_to_free',
          task: this.#task,
          primaryProvider: this.#primary.key,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
      this.#usedFallback = true;
      const fallback = this.#getFallback();
      const fallbackMax = fallback.capabilities().maximumResults;
      const safeRequest: SearchRequest = {
        ...request,
        resultLimit: Math.min(request.resultLimit, fallbackMax),
      };
      return fallback.search(safeRequest, context);
    }
  }
}
