import type { LLMProvider, LLMRequest } from './provider';

const PERPLEXITY_CHAT_URL = 'https://api.perplexity.ai/chat/completions';
export const DEFAULT_PERPLEXITY_RESEARCH_MODEL = 'sonar-pro';
const DEFAULT_PERPLEXITY_TIMEOUT_MS = 35_000;

export interface PerplexityProviderOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
  disableSearch?: boolean;
  fetchImplementation?: typeof fetch;
}

export interface PerplexityCallOptions {
  temperature?: number;
  timeoutMs?: number;
  disableSearch?: boolean;
}

/**
 * Perplexity Sonar LLM provider for paid-tier research reasoning, candidate extraction,
 * and evidence-grounded prospect analysis.
 *
 * Uses `disable_search: true` by default because MARCOM's Research Agent already gathers
 * numbered web sources via PerplexitySearchProvider and strictly validates all claims
 * against those supplied source IDs.
 */
export class PerplexityProvider implements LLMProvider {
  readonly name = 'perplexity';
  readonly model: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #url: string;
  readonly #disableSearch: boolean;
  readonly #fetch: typeof fetch;

  constructor(options: PerplexityProviderOptions = {}) {
    this.#apiKey = (options.apiKey ?? process.env.PERPLEXITY_API_KEY ?? '').trim();
    if (!this.#apiKey) {
      throw new Error('PERPLEXITY_API_KEY is not set.');
    }
    this.model =
      options.model?.trim() ||
      process.env.PAID_PERPLEXITY_RESEARCH_MODEL?.trim() ||
      process.env.PAID_PERPLEXITY_MODEL?.trim() ||
      DEFAULT_PERPLEXITY_RESEARCH_MODEL;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_PERPLEXITY_TIMEOUT_MS;
    const base = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
    this.#url = base ? `${base}/chat/completions` : PERPLEXITY_CHAT_URL;
    this.#disableSearch = options.disableSearch ?? true;
    this.#fetch = options.fetchImplementation ?? fetch;
  }

  async #sendCompletion(
    request: LLMRequest,
    opts: PerplexityCallOptions | undefined,
    includeDisableSearch: boolean,
  ): Promise<Response> {
    const payload: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      max_tokens: request.maxTokens ?? 4096,
      temperature: opts?.temperature ?? 0.15,
    };

    const disableSearch = opts?.disableSearch ?? this.#disableSearch;
    if (includeDisableSearch && disableSearch) {
      payload.disable_search = true;
    }

    const timeoutMs = opts?.timeoutMs ?? this.#timeoutMs;
    return this.#fetch(this.#url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async complete(request: LLMRequest, opts?: PerplexityCallOptions): Promise<string> {
    const disableSearch = opts?.disableSearch ?? this.#disableSearch;
    let response = await this.#sendCompletion(request, opts, disableSearch);

    // If a Perplexity model/endpoint rejects `disable_search`, retry once without it.
    if (response.status === 400 && disableSearch) {
      response = await this.#sendCompletion(request, opts, false);
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Perplexity API Error (${response.status}): ${errorText.slice(0, 300)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: unknown };
      }>;
    };

    const content = data.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) {
      throw new Error('No text returned from Perplexity.');
    }

    return text;
  }
}
