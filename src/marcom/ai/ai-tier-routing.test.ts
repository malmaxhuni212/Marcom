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
  selectWriterQualityTier,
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

  // Sweet Spot paid research: Perplexity live web search + Gemini 2.5 Flash extraction LLM
  const paidResearch = resolveResearchProviders('paid', { env: PAID_ENV });
  assert.equal(paidResearch.llmProvider.name, 'gemini');
  assert.equal(paidResearch.llmProvider.model, 'gemini-2.5-flash');
  assert.equal(paidResearch.searchProvider.key, 'perplexity');

  // When GEMINI_API_KEY is missing, paid research LLM falls back cleanly to Perplexity Sonar ($1/$1)
  const perplexityOnlyResearch = resolveResearchProviders('paid', {
    env: {
      PERPLEXITY_API_KEY: 'test-perplexity-key',
      SEARCH_PROVIDER: 'exa',
      EXA_API_KEY: 'test-exa-key',
    },
  });
  assert.equal(perplexityOnlyResearch.llmProvider.name, 'perplexity');
  assert.equal(perplexityOnlyResearch.llmProvider.model, 'sonar');
  assert.equal(perplexityOnlyResearch.searchProvider.key, 'perplexity');

  // Explicit PAID_PERPLEXITY_RESEARCH_MODEL override still takes precedence over Gemini
  const overridePerplexityResearch = resolveResearchProviders('paid', {
    env: { ...PAID_ENV, PAID_PERPLEXITY_RESEARCH_MODEL: 'sonar-pro' },
  });
  assert.equal(overridePerplexityResearch.llmProvider.name, 'perplexity');
  assert.equal(overridePerplexityResearch.llmProvider.model, 'sonar-pro');

  // When PERPLEXITY_API_KEY is missing, paid research LLM uses Gemini and search falls back to Exa
  const geminiOnlyResearch = resolveResearchProviders('paid', {
    env: {
      GEMINI_API_KEY: 'test-gemini-key',
      SEARCH_PROVIDER: 'exa',
      EXA_API_KEY: 'test-exa-key',
    },
  });
  assert.equal(geminiOnlyResearch.llmProvider.name, 'gemini');
  assert.equal(geminiOnlyResearch.searchProvider.key, 'exa');

  // Sweet Spot paid personalization: flagship (8-10 / rewrites) -> gpt-4o, standard (1-7 / social DMs) -> gpt-4o-mini
  const flagshipPersonalization = resolvePersonalizationProviders('paid', {
    env: PAID_ENV,
    writerQualityTier: 'flagship',
  });
  assert.equal(flagshipPersonalization.strategistProvider.name, 'gemini');
  assert.equal(flagshipPersonalization.writerProvider.name, 'openai');
  assert.equal(flagshipPersonalization.writerProvider.model, 'gpt-4o');

  const standardPersonalization = resolvePersonalizationProviders('paid', {
    env: PAID_ENV,
    writerQualityTier: 'standard',
  });
  assert.equal(standardPersonalization.strategistProvider.name, 'gemini');
  assert.equal(standardPersonalization.writerProvider.name, 'openai');
  assert.equal(standardPersonalization.writerProvider.model, 'gpt-4o-mini');

  // Explicit PAID_OPENAI_MODEL override always wins even on standard tier
  const overrideOpenAi = resolvePersonalizationProviders('paid', {
    env: { ...PAID_ENV, PAID_OPENAI_MODEL: 'gpt-4o' },
    writerQualityTier: 'standard',
  });
  assert.equal(overrideOpenAi.writerProvider.model, 'gpt-4o');

  // Quality-tier selector rules
  assert.equal(selectWriterQualityTier({ leadRating: 9 }), 'flagship');
  assert.equal(selectWriterQualityTier({ leadRating: 8 }), 'flagship');
  assert.equal(selectWriterQualityTier({ leadRating: 7 }), 'standard');
  assert.equal(selectWriterQualityTier({ fitScore: 85 }), 'flagship');
  assert.equal(selectWriterQualityTier({ fitScore: 65 }), 'standard');
  assert.equal(selectWriterQualityTier({ leadRating: 5, isFeedbackRewrite: true }), 'flagship');
  assert.equal(selectWriterQualityTier({ leadRating: 10, secondaryChannel: 'linkedin' }), 'standard');
  assert.equal(selectWriterQualityTier({ leadRating: 9, secondaryChannel: 'email' }), 'flagship');
  assert.equal(selectWriterQualityTier({ leadRating: 6, secondaryChannel: 'email' }), 'standard');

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
  assert.equal(paidOnlyResearch.llmProvider.name, 'gemini');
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

test('PerplexityProvider defaults to cost-optimized sonar and retries without disable_search on 400', async () => {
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
  assert.equal(calls[0]?.body.model, 'sonar');
  assert.equal(calls[0]?.body.disable_search, true);
  assert.equal(calls[1]?.body.disable_search, undefined);
});

test('Research Agent skips redundant paid organisation contact searches when $0 direct website scrape finds a verified email', async () => {
  const { runResearchAgent } = await import('../agents/research/agent');
  const { InMemoryStore } = await import('../memory/store');

  const emptyStore = new InMemoryStore({
    lunim: [],
    projects: [],
    prospects: [],
    relationships: [],
    decisions: [],
    learnings: [],
  });

  const searchQueries: string[] = [];
  const fakeSearch: SearchProvider = {
    key: 'perplexity',
    capabilities: () => ({ maximumResults: 10, supportsDomainFilters: true, supportsCategory: false }),
    async search(req) {
      searchQueries.push(req.query);
      return {
        providerKey: 'perplexity',
        providerRequestId: `req-${searchQueries.length}`,
        query: req.query,
        candidates: [
          {
            providerResultId: 'c1',
            url: 'https://indiepoetrypress.co.uk',
            title: 'Indie Poetry Press — Independent Publisher',
            author: null,
            publishedAt: null,
            text: 'Indie Poetry Press publishes debut poetry pamphlets in the UK.',
            highlights: ['Independent UK poetry publisher'],
            score: 0.95,
          },
        ],
        latencyMs: 15,
        usage: { requests: 1, estimatedCostUsd: 0.005 },
        warnings: [],
      };
    },
  };

  const fakeLlm: LLMProvider = {
    name: 'gemini',
    model: 'gemini-2.5-flash',
    async complete() {
      return JSON.stringify({
        name: 'Indie Poetry Press',
        entity_kind: 'organisation',
        identity_verified: true,
        role: null,
        organisation: 'Indie Poetry Press',
        country: 'UK',
        location: 'London',
        websites: [{ url: 'https://indiepoetrypress.co.uk', type: 'company', title: 'Indie Poetry Press' }],
        social_profiles: [],
        public_contact: [
          {
            kind: 'email',
            value: 'editors@indiepoetrypress.co.uk',
            is_professional: true,
            source_ids: ['S1'],
            confidence: 'verified',
          },
        ],
        key_contacts: [],
        background: ['Independent UK poetry publisher'],
        work_and_projects: ['Publishes debut poetry pamphlets in the UK'],
        achievements: [],
        industry_activity: [],
        criteria: [],
        evidence: [
          {
            claim: 'Publishes debut poetry pamphlets in the UK',
            field: 'work_and_projects',
            sources: ['S1'],
            confidence: 'high',
            quote: 'Publishes debut poetry pamphlets in the UK',
          },
        ],
        sources: [{ id: 'S1', url: 'https://indiepoetrypress.co.uk/contact', title: 'Contact', type: 'website' }],
        unknowns: [],
        contradictions: [],
        fit_score: 9,
        fit_rationale: 'Direct independent UK poetry press match.',
        summary: 'Independent UK poetry publisher.',
        confidence: 'high',
      });
    },
  };

  const brief = {
    schema_version: '1.0',
    project: {
      name: 'Maya Poetry Book Awards 2027',
      description: 'International poetry book awards for indie poets and small presses.',
      primary_objective: 'Partner with independent poetry presses.',
      secondary_objectives: [],
      timeline: null,
      notes: [],
    },
    targets: [
      {
        id: 't1',
        target_type: 'Small Poetry Presses',
        entity_kind: 'organisation' as const,
        description: 'Independent poetry publishers',
        priority: 'primary' as const,
        geography: ['UK'],
        qualification_criteria: [{ text: 'Publishes independent poetry books', needs_operational_definition: false }],
        exclusion_criteria: [],
      },
    ],
    outreach: {
      objectives: ['Invite press partnership'],
      preferred_channels: ['email'],
      tone: 'warm',
      key_messages: [],
      constraints: [],
    },
    research: {
      required_fields: ['email', 'website'],
      preferred_source_types: ['official websites'],
      evidence_requirements: [],
      verification_requirements: [],
      search_settings: {
        keywords: ['independent poetry press'],
        excluded_sources: [],
        preferred_sources: [],
      },
    },
    database: { fields: [] },
    human_review_items: [],
    unknowns_requiring_confirmation: [],
    ambiguities: [],
    conflicts: [],
    confidence: 'high' as const,
  } as unknown as Parameters<typeof runResearchAgent>[0]['brief'];

  const entry = await runResearchAgent({
    projectId: 'proj-sweet-spot-test',
    brief,
    targetId: 't1',
    seed: {
      name: 'Indie Poetry Press',
      entity_kind: 'organisation',
      website: 'https://indiepoetrypress.co.uk',
    },
    store: emptyStore,
    searchProvider: fakeSearch,
    llmProvider: fakeLlm,
    directFetch: async () => ({
      pages: [
        {
          url: 'https://indiepoetrypress.co.uk/contact',
          title: 'Contact — Indie Poetry Press',
          text: 'Publishes debut poetry pamphlets in the UK. Reach our editorial desk at editors@indiepoetrypress.co.uk.',
          emails: ['editors@indiepoetrypress.co.uk'],
          socialUrls: [],
          retrievedAt: new Date().toISOString(),
        },
      ],
      combinedText: 'Publishes debut poetry pamphlets in the UK. Reach our editorial desk at editors@indiepoetrypress.co.uk.',
      emails: ['editors@indiepoetrypress.co.uk'],
      socialUrls: [],
      fetchedOk: true,
    }),
  });

  // Only 1 paid search ran (primary) — the 2 extra paid org contact searches were skipped because $0 direct scrape found the email!
  assert.equal(searchQueries.length, 1);
  assert.ok(
    entry.record.public_contact.some((c) => c.kind === 'email' && c.value === 'editors@indiepoetrypress.co.uk'),
  );

  // When direct scrape finds NO email, contact searches STILL run so contact coverage is never lost
  searchQueries.length = 0;
  await runResearchAgent({
    projectId: 'proj-sweet-spot-test',
    brief,
    targetId: 't1',
    seed: {
      name: 'Indie Poetry Press',
      entity_kind: 'organisation',
      website: 'https://indiepoetrypress.co.uk',
    },
    store: emptyStore,
    searchProvider: fakeSearch,
    llmProvider: fakeLlm,
    directFetch: async () => ({
      pages: [],
      combinedText: '',
      emails: [],
      socialUrls: [],
      fetchedOk: false,
      skipReason: 'Blocked',
    }),
  });
  assert.equal(searchQueries.length, 3);
});

test('Paid-model lockdown: Stage 4 deep research requires admin-approved paid access and background jobs bind to requestedByUserId', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const {
    ImportWaterfallJobPayloadSchema,
    ResearchJobPayloadSchema,
  } = await import('../research/job-contract');
  const { resolveUserAiEntitlement } = await import('./tier');

  const collaboratorUserId = '30000000-0000-4000-8000-000000000099';
  const planId = '40000000-0000-4000-8000-000000000011';

  // Job payload schemas preserve requestedByUserId for shared-project background entitlement checks
  const researchPayload = ResearchJobPayloadSchema.parse({
    schemaVersion: 1,
    batchId: 'batch-1',
    batchNumber: 1,
    searchPlanVersionId: planId,
    targetId: 't1',
    requestedCount: 10,
    requestedByUserId: collaboratorUserId,
  });
  assert.equal(researchPayload.requestedByUserId, collaboratorUserId);

  const waterfallPayload = ImportWaterfallJobPayloadSchema.parse({
    schemaVersion: 1,
    mode: 'import_waterfall',
    batchId: 'batch-2',
    batchNumber: 2,
    searchPlanVersionId: planId,
    targetId: 't1',
    requestedCount: 50,
    autoFindEmails: false,
    autoEmailMinFit: 7,
    autoDeepResearch: false,
    autoDeepResearchMinFit: 7,
    requestedByUserId: collaboratorUserId,
  });
  assert.equal(waterfallPayload.requestedByUserId, collaboratorUserId);

  // Even when a shared campaign belongs to LOCAL_WORKSPACE_ID (admin workspace), resolving entitlement
  // with requestedByUserId strictly denies paid models to an unapproved collaborator.
  const collaboratorEntitlement = await resolveUserAiEntitlement({
    isGuest: false,
    actor: {
      workspaceId: LOCAL_WORKSPACE_ID,
      userId: collaboratorUserId,
      membershipId: LOCAL_MEMBERSHIP_ID,
    },
    userEmail: 'unapproved.collaborator@example.com',
    env: {},
  });
  assert.equal(collaboratorEntitlement.canUsePaidModels, false);
  assert.equal(collaboratorEntitlement.tier, 'free');

  // Verify Stage 4 deep research is gated with 403 on import-leads, enrich-leads, and job-runner
  const importRoute = readFileSync(
    join(process.cwd(), 'src', 'app', 'api', 'projects', '[id]', 'import-leads', 'route.ts'),
    'utf8',
  );
  assert.match(importRoute, /autoDeepResearch && !modelGate\.entitlement\.canUsePaidModels/);
  assert.match(importRoute, /requestedByUserId:\s*callerActor\.userId/);

  const enrichRoute = readFileSync(
    join(process.cwd(), 'src', 'app', 'api', 'projects', '[id]', 'enrich-leads', 'route.ts'),
    'utf8',
  );
  assert.match(enrichRoute, /mode === 'deep_research' && !modelGate\.entitlement\.canUsePaidModels/);
  assert.match(enrichRoute, /requestedByUserId:\s*callerActor\.userId/);

  const jobRunner = readFileSync(
    join(process.cwd(), 'src', 'marcom', 'research', 'job-runner.ts'),
    'utf8',
  );
  assert.match(jobRunner, /wf\.requestedByUserId/);
  assert.match(jobRunner, /claimed\.payload\.requestedByUserId/);
  assert.match(jobRunner, /PAID_MODEL_FORBIDDEN/);
});
