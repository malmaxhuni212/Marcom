import type { LLMProvider, LLMRequest } from './provider';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_GEMINI_TIMEOUT_MS = 35_000;

export interface GeminiProviderOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImplementation?: typeof fetch;
}

export interface GeminiCallOptions {
  temperature?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

function shouldRequestJson(request: LLMRequest, opts?: GeminiCallOptions): boolean {
  if (opts?.jsonMode || request.responseSchema !== undefined) return true;
  return /\bjson\b/i.test(`${request.system}\n${request.user}`);
}

export class GeminiProvider implements LLMProvider {
  readonly name = 'gemini';
  readonly model: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: GeminiProviderOptions | string = {}) {
    const normalized: GeminiProviderOptions =
      typeof options === 'string' ? { apiKey: options } : options;
    this.#apiKey = (normalized.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    if (!this.#apiKey) {
      throw new Error('GEMINI_API_KEY is not set.');
    }
    this.model =
      normalized.model?.trim() ||
      process.env.PAID_GEMINI_MODEL?.trim() ||
      DEFAULT_GEMINI_MODEL;
    this.#timeoutMs = normalized.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
    this.#fetch = normalized.fetchImplementation ?? fetch;
  }

  async complete(request: LLMRequest, opts?: GeminiCallOptions): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model,
    )}:generateContent`;

    const generationConfig: Record<string, unknown> = {
      temperature: opts?.temperature ?? 0.15,
      maxOutputTokens: request.maxTokens ?? 4096,
    };
    if (/^gemini-2\.5-flash/i.test(this.model)) {
      // Prevent dynamic thinking tokens from consuming maxOutputTokens or timing out structured JSON extraction.
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    if (shouldRequestJson(request, opts)) {
      generationConfig.responseMimeType = 'application/json';
    }

    const payload = {
      systemInstruction: {
        parts: [{ text: request.system }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: request.user }],
        },
      ],
      generationConfig,
    };

    const timeoutMs = opts?.timeoutMs ?? this.#timeoutMs;
    const response = await this.#fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.#apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Gemini API Error (${response.status}): ${errorText.slice(0, 300)}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
      }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((part) => !part.thought && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('')
      .trim();

    if (!text) {
      throw new Error('No text returned from Gemini.');
    }

    return text;
  }
}
