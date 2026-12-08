import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_MEMBERSHIP_ID, LOCAL_USER_ID, LOCAL_WORKSPACE_ID } from '@/db/local-actor';
import { GeminiProvider } from '../llm/gemini';
import { OpenAIProvider } from '../llm/openai-provider';
import type { LLMProvider } from '../llm/provider';
import { PerplexitySearchProvider } from '../search/perplexity-search-provider';
import type { SearchProvider } from '../search/provider';
import { FallbackLLMProvider, FallbackSearchProvider } from './fallback-providers';
import {
  resolveBriefAnalyzerProvider,
  resolvePersonalizationProviders,
  resolveResearchProviders,
} from './provider-factory';
import { parsePaidAllowlistEmails, resolveAiTierForActor } from './tier';

const PAID_ENV = {
  GEMINI_API_KEY: 'test-gemini-key',
  PERPLEXITY_API_KEY: 'test-perplexity-key',
  OPENAI_API_KEY: 'test-openai-key',
  SEARCH_PROVIDER: 'exa',
  EXA_API_KEY: 'test-exa-key',
  PAID_AI_ALLOWLIST_EMAILS: 'Founder@Lunim.io, team.lead@example.com',
};

test('AI tier resolution grants paid ONLY to Shared Team Pilot and PAID_AI_ALLOWLIST_EMAILS', async () => {
  const allowlist = parsePaidAllowlistEmails('Founder@Lunim.io; team@lunim.io, invalid');
  assert.deepEqual([...allowlist].sort(), ['founder@lunim.io', 'team@lunim.io']);

  // Guest always gets free
  assert.equal(
    await resolveAiTierForActor({ isGuest: true, env: PAID_ENV }),
    'free',
  );

  // Shared Team Pilot always gets paid
  assert.equal(
    await resolveAiTierForActor({
      isGuest: false,
      actor: {
        workspaceId: LOCAL_WORKSPACE_ID,
        userId: LOCAL_USER_ID,
        membershipId: LOCAL_MEMBERSHIP_ID,
      },
      env: {},
    }),
    'paid',
  );

  const personalActor = {
    workspaceId: '20000000-0000-4000-8000-000000000001',
    userId: '20000000-0000-4000-8000-000000000002',
    membershipId: '20000000-0000-4000-8000-000000000003',
  };

  // Allowlisted individual email gets paid
  assert.equal(
    await resolveAiTierForActor({
      isGuest: false,
      actor: personalActor,
      userEmail: 'founder@lunim.io',
      env: PAID_ENV,
    }),
    'paid',
  );

  // Public individual signup NOT in allowlist strictly gets free
  assert.equal(
    await resolveAiTierForActor({
      isGuest: false,
      actor: personalActor,
      userEmail: 'random.public.user@gmail.com',
      env: PAID_ENV,
    }),
    'free',
  );
});

test('Provider factory maps paid tier to Gemini/Perplexity/OpenAI and keeps free tier on Groq/Exa', () => {
  // Paid tier routing
  const paidBrief = resolveBriefAnalyzerProvider('paid', { env: PAID_ENV });
  assert.equal(paidBrief.name, 'gemini');

  const paidResearch = resolveResearchProviders('paid', { env: PAID_ENV });
  assert.equal(paidResearch.llmProvider.name, 'perplexity');
  assert.equal(paidResearch.llmProvider.model, 'sonar-pro');
  assert.equal(paidResearch.searchProvider.key, 'perplexity');

  // When PERPLEXITY_API_KEY is missing, paid research LLM falls back to Gemini
  const geminiOnlyResearch = resolveResearchProviders('paid', {
    env: {
      GEMINI_API_KEY: 'test-gemini-key',
      SEARCH_PROVIDER: 'exa',
      EXA_API_KEY: 'test-exa-key',
    },
  });
  assert.equal(geminiOnlyResearch.llmProvider.name, 'gemini');
  assert.equal(geminiOnlyResearch.searchProvider.key, 'exa');

  const paidPersonalization = resolvePersonalizationProviders('paid', { env: PAID_ENV });
  assert.equal(paidPersonalization.strategistProvider.name, 'gemini');
  assert.equal(paidPersonalization.writerProvider.name, 'openai');

  // Free tier NEVER touches paid providers even when paid keys are set in env
  const freeBrief = resolveBriefAnalyzerProvider('free', { env: PAID_ENV });
  assert.equal(freeBrief.name, 'groq');

  const freeResearch = resolveResearchProviders('free', { env: PAID_ENV });
  assert.equal(freeResearch.llmProvider.name, 'groq');
  assert.equal(freeResearch.searchProvider.key, 'exa');

  const freePersonalization = resolvePersonalizationProviders('free', { env: PAID_ENV });
  assert.equal(freePersonalization.strategistProvider.name, 'groq');
  assert.equal(freePersonalization.writerProvider.name, 'groq');

  // Paid tier silently uses free providers when paid keys are missing
  const noPaidKeysEnv = { SEARCH_PROVIDER: 'exa', EXA_API_KEY: 'test-exa-key' };
  assert.equal(resolveBriefAnalyzerProvider('paid', { env: noPaidKeysEnv }).name, 'groq');
  assert.equal(resolveResearchProviders('paid', { env: noPaidKeysEnv }).searchProvider.key, 'exa');
  assert.equal(resolvePersonalizationProviders('paid', { env: noPaidKeysEnv }).writerProvider.name, 'groq');

  // Paid tier works cleanly even when free keys (GROQ_API_KEY / EXA_API_KEY) are commented out
  const paidOnlyEnv = {
    GEMINI_API_KEY: 'test-gemini-key',
    PERPLEXITY_API_KEY: 'test-perplexity-key',
    OPENAI_API_KEY: 'test-openai-key',
    SEARCH_PROVIDER: 'exa',
  };
  assert.equal(resolveBriefAnalyzerProvider('paid', { env: paidOnlyEnv }).name, 'gemini');
  const paidOnlyResearch = resolveResearchProviders('paid', { env: paidOnlyEnv });
  assert.equal(paidOnlyResearch.llmProvider.name, 'perplexity');
  assert.equal(paidOnlyResearch.searchProvider.key, 'perplexity');
  assert.equal(resolvePersonalizationProviders('paid', { env: paidOnlyEnv }).writerProvider.name, 'openai');
});

test('FallbackLLMProvider and FallbackSearchProvider silently fall back to free providers on runtime error', async () => {
  const failingPrimary: LLMProvider = {
    name: 'openai',
    model: 'gpt-4o',
    async complete() {
      throw new Error('OpenAI API Error (429): Rate limit exceeded');
    },
  };
  let fallbackCalls = 0;
  const freeFallback: LLMProvider = {
    name: 'groq',
    model: 'openai/gpt-oss-20b',
    async complete() {
      fallbackCalls += 1;
      return '{"ok":true}';
    },
  };

  const wrappedLlm = new FallbackLLMProvider({
    task: 'personalization_writer',
    primary: failingPrimary,
    fallbackFactory: () => freeFallback,
  });
  const llmText = await wrappedLlm.complete({ system: 'Return JSON', user: 'Draft outreach' });
  assert.equal(llmText, '{"ok":true}');
  assert.equal(fallbackCalls, 1);
  assert.equal(wrappedLlm.name, 'groq');

  const failingSearch: SearchProvider = {
    key: 'perplexity',
    capabilities: () => ({ maximumResults: 20, supportsDomainFilters: true, supportsCategory: false }),
    async search() {
      throw new Error('Perplexity temporarily unavailable');
    },
  };
  const fallbackSearch: SearchProvider = {
    key: 'exa',
    capabilities: () => ({ maximumResults: 10, supportsDomainFilters: true, supportsCategory: true }),
    async search(req) {
      return {
        providerKey: 'exa',
        providerRequestId: 'exa-fallback-1',
        query: req.query,
        candidates: [
          {
            providerResultId: 'exa-1',
            url: 'https://example.org/profile',
            title: 'Fallback Profile',
            author: null,
            publishedAt: null,
            text: 'Verified fallback result',
            highlights: ['Verified fallback result'],
            score: 0.9,
          },
        ],
        latencyMs: 12,
        usage: { requests: 1, estimatedCostUsd: null },
        warnings: [],
      };
    },
  };

  const wrappedSearch = new FallbackSearchProvider({
    task: 'research_search',
    primary: failingSearch,
    fallbackFactory: () => fallbackSearch,
  });
  const searchResp = await wrappedSearch.search({
    query: 'film festival programmers UK',
    resultLimit: 15,
    includeDomains: [],
    excludeDomains: [],
  });
  assert.equal(searchResp.providerKey, 'exa');
  assert.equal(searchResp.candidates.length, 1);
  assert.equal(wrappedSearch.key, 'exa');
});

test('GeminiProvider, OpenAIProvider, and PerplexitySearchProvider format requests and validate responses safely', async () => {
  // Gemini: sends key via header (not URL)
  let geminiUrl = '';
  let geminiHeaderKey = '';
  const gemini = new GeminiProvider({
    apiKey: 'secret-gem-key',
    model: 'gemini-2.5-flash',
    fetchImplementation: async (input, init) => {
      geminiUrl = String(input);
      geminiHeaderKey = new Headers(init?.headers).get('x-goog-api-key') ?? '';
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"project_name":"Test"}' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const gemResult = await gemini.complete({ system: 'Output JSON', user: 'Brief text' });
  assert.equal(gemResult, '{"project_name":"Test"}');
  assert.equal(geminiHeaderKey, 'secret-gem-key');
  assert.equal(geminiUrl.includes('secret-gem-key'), false);

  // OpenAI: sends Bearer token and json_object format
  let openAiBody: Record<string, unknown> = {};
  const openai = new OpenAIProvider({
    apiKey: 'secret-oa-key',
    model: 'gpt-4o',
    fetchImplementation: async (_input, init) => {
      openAiBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"email_subject":"Hello"}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const oaResult = await openai.complete({ system: 'Return valid JSON', user: 'Write outreach' });
  assert.equal(oaResult, '{"email_subject":"Hello"}');
  assert.deepEqual(openAiBody.response_format, { type: 'json_object' });

  // Perplexity Search: maps results and filters unsafe URLs
  const perplexity = new PerplexitySearchProvider({
    apiKey: 'secret-pplx-key',
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          id: 'req-123',
          results: [
            { title: 'Valid Org', url: 'https://valid.org/about', snippet: 'Real snippet', date: '2026-05-01' },
            { title: 'Unsafe', url: 'javascript:alert(1)', snippet: 'Bad' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  });
  const pplxResp = await perplexity.search({
    query: 'independent film distributors',
    resultLimit: 5,
    includeDomains: [],
    excludeDomains: ['spam.example'],
  });
  assert.equal(pplxResp.providerKey, 'perplexity');
  assert.equal(pplxResp.candidates.length, 1);
  assert.equal(pplxResp.candidates[0]?.url, 'https://valid.org/about');
  assert.equal(pplxResp.warnings.length, 1);
});

test('Feature 2: model registry classifies free/paid tiers and enforces 403 Forbidden for unauthorized paid model requests', async () => {
  const { MODEL_REGISTRY } = await import('./model-registry');
  const { enforceRequestedModelAccess, resolveUserAiEntitlement } = await import('./tier');

  // Every model in the registry has an explicit 'free' or 'paid' tier
  assert.ok(MODEL_REGISTRY.length >= 5);
  for (const model of MODEL_REGISTRY) {
    assert.ok(model.tier === 'free' || model.tier === 'paid', `Model ${model.id} must have an explicit tier`);
  }

  // System pilot admin (LOCAL_USER_ID / shared-pilot) gets isAdmin=true and canUsePaidModels=true
  const pilotAdmin = await resolveUserAiEntitlement({
    isGuest: false,
    actor: {
      workspaceId: LOCAL_WORKSPACE_ID,
      userId: LOCAL_USER_ID,
      membershipId: LOCAL_MEMBERSHIP_ID,
    },
    env: {},
  });
  assert.equal(pilotAdmin.isAdmin, true);
  assert.equal(pilotAdmin.canUsePaidModels, true);
  assert.equal(pilotAdmin.tier, 'paid');

  // Newly registered / regular user defaults to free models only
  const regularActor = {
    workspaceId: '20000000-0000-4000-8000-000000000001',
    userId: '20000000-0000-4000-8000-000000000002',
    membershipId: '20000000-0000-4000-8000-000000000003',
  };
  const regularEntitlement = await resolveUserAiEntitlement({
    isGuest: false,
    actor: regularActor,
    userEmail: 'new.signup@example.com',
    env: {},
  });
  assert.equal(regularEntitlement.isAdmin, false);
  assert.equal(regularEntitlement.canUsePaidModels, false);
  assert.equal(regularEntitlement.tier, 'free');

  // Unauthorized user requesting a paid model is strictly rejected with 403 Forbidden
  const rejectedPaidModel = await enforceRequestedModelAccess({
    isGuest: false,
    actor: regularActor,
    userEmail: 'new.signup@example.com',
    requestedModel: 'gpt-4o',
    env: {},
  });
  assert.equal(rejectedPaidModel.ok, false);
  if (!rejectedPaidModel.ok) {
    assert.equal(rejectedPaidModel.status, 403);
    assert.equal(rejectedPaidModel.response.status, 403);
  }

  // Unauthorized user requesting a free model is allowed
  const allowedFreeModel = await enforceRequestedModelAccess({
    isGuest: false,
    actor: regularActor,
    userEmail: 'new.signup@example.com',
    requestedModel: 'openai/gpt-oss-20b',
    env: {},
  });
  assert.equal(allowedFreeModel.ok, true);
  if (allowedFreeModel.ok) {
    assert.equal(allowedFreeModel.effectiveTier, 'free');
  }

  // Guest requesting paid tier is strictly rejected with 403 Forbidden
  const rejectedGuest = await enforceRequestedModelAccess({
    isGuest: true,
    requestedTier: 'paid',
    env: {},
  });
  assert.equal(rejectedGuest.ok, false);
  if (!rejectedGuest.ok) {
    assert.equal(rejectedGuest.status, 403);
  }

  // Admin requesting a paid model is permitted
  const allowedAdminPaid = await enforceRequestedModelAccess({
    isGuest: false,
    actor: {
      workspaceId: LOCAL_WORKSPACE_ID,
      userId: LOCAL_USER_ID,
      membershipId: LOCAL_MEMBERSHIP_ID,
    },
    requestedModel: 'gpt-4o',
    env: {},
  });
  assert.equal(allowedAdminPaid.ok, true);
  if (allowedAdminPaid.ok) {
    assert.equal(allowedAdminPaid.effectiveTier, 'paid');
    assert.equal(allowedAdminPaid.requestedModel?.id, 'gpt-4o');
  }
});

test('Netlify worker safety: tier.ts does not import next/server and Gemini 2.5 Flash disables thinking budget for structured JSON', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const tierSource = readFileSync(join(process.cwd(), 'src', 'marcom', 'ai', 'tier.ts'), 'utf8');
  assert.equal(
    /from\s+['"]next\//.test(tierSource),
    false,
    'tier.ts must not import next/* because it is bundled into the standalone ESM Netlify background worker',
  );

  const { GeminiProvider } = await import('../llm/gemini');
  let capturedBody: Record<string, unknown> | null = null;
  const gemini = new GeminiProvider({
    apiKey: 'test-key',
    model: 'gemini-2.5-flash',
    fetchImplementation: (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'internal reasoning...', thought: true },
                  { text: '{"candidates":[]}' },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const out = await gemini.complete({
    system: 'Return JSON only.',
    user: 'Extract candidates',
    maxTokens: 2500,
  });
  assert.equal(out, '{"candidates":[]}');
  const genConfig = (capturedBody as { generationConfig?: { thinkingConfig?: { thinkingBudget?: number } } } | null)
    ?.generationConfig;
  assert.equal(genConfig?.thinkingConfig?.thinkingBudget, 0);
});

test('PerplexityProvider formats research LLM requests with sonar-pro and retries without disable_search on 400', async () => {
  const { PerplexityProvider } = await import('../llm/perplexity-provider');
  const calls: Array<{ auth: string; body: Record<string, unknown> }> = [];
  const provider = new PerplexityProvider({
    apiKey: 'secret-pplx-llm-key',
    fetchImplementation: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      calls.push({ auth, body });
      if (calls.length === 1) {
        return new Response('disable_search unsupported', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"candidates":[{"name":"Test Press"}]}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const text = await provider.complete({
    system: 'Return JSON only.',
    user: 'Extract candidates from supplied evidence.',
    maxTokens: 2500,
  });
  assert.equal(text, '{"candidates":[{"name":"Test Press"}]}');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.auth, 'Bearer secret-pplx-llm-key');
  assert.equal(calls[0]?.body.model, 'sonar-pro');
  assert.equal(calls[0]?.body.disable_search, true);
  assert.equal(calls[1]?.body.disable_search, undefined);
});
