import type { LLMProvider, LLMRequest } from './provider';

const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o';
const DEFAULT_OPENAI_TIMEOUT_MS = 22_000;

export interface OpenAIProviderOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
  fetchImplementation?: typeof fetch;
}

export interface OpenAICallOptions {
  temperature?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

function usesMaxCompletionTokens(model: string): boolean {
  return /^(o1|o3|o4|gpt-5)/i.test(model);
}

function supportsCustomTemperature(model: string): boolean {
  return !/^(o1|o3|o4)/i.test(model);
}

function shouldRequestJsonObject(request: LLMRequest, opts?: OpenAICallOptions): boolean {
  // OpenAI requires the word "JSON" to appear in the messages when response_format=json_object is set.
  const hasJsonWord = /\bjson\b/i.test(`${request.system}\n${request.user}`);
  if (!hasJsonWord) return false;
  return Boolean(opts?.jsonMode || request.responseSchema !== undefined || hasJsonWord);
}

export class OpenAIProvider implements LLMProvider {
  readonly name = 'openai';
  readonly model: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #url: string;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAIProviderOptions = {}) {
    this.#apiKey = (options.apiKey ?? process.env.OPENAI_API_KEY ?? '').trim();
    if (!this.#apiKey) {
      throw new Error('OPENAI_API_KEY is not set.');
    }
    this.model =
      options.model?.trim() ||
      process.env.PAID_OPENAI_MODEL?.trim() ||
      DEFAULT_OPENAI_MODEL;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS;
    const base = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
    this.#url = base ? `${base}/chat/completions` : OPENAI_CHAT_URL;
    this.#fetch = options.fetchImplementation ?? fetch;
  }

  async complete(request: LLMRequest, opts?: OpenAICallOptions): Promise<string> {
    const maxTokens = request.maxTokens ?? 3500;
    const payload: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
    };

    if (usesMaxCompletionTokens(this.model)) {
      payload.max_completion_tokens = maxTokens;
    } else {
      payload.max_tokens = maxTokens;
    }

    if (supportsCustomTemperature(this.model)) {
      payload.temperature = opts?.temperature ?? 0.25;
    }

    if (shouldRequestJsonObject(request, opts)) {
      payload.response_format = { type: 'json_object' };
    }

    const timeoutMs = opts?.timeoutMs ?? this.#timeoutMs;
    const response = await this.#fetch(this.#url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`OpenAI API Error (${response.status}): ${errorText.slice(0, 300)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: { content?: unknown };
      }>;
    };

    const content = data.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) {
      throw new Error('No text returned from OpenAI.');
    }

    return text;
  }
}
