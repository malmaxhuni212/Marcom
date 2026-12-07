import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMProvider } from '../../llm/provider';
import type { SearchProvider, SearchRequest } from '../../search/provider';
import type { StructuredBrief } from '../../schemas/structured-brief';
import type { PersonalizationEntry } from '../../schemas/personalization';
import { InMemoryStore } from '../../memory/store';
import { buildDiscoveryQuery, discoverProspectSeeds } from './discovery';
import { buildContactQueries, isOrganisationProspect, runResearchAgent } from './agent';
import { normalizeAndQA } from './qa';
import { resolveResearchSourcePreferences } from './source-preferences';
import {
  buildDiscoveryLearningPromptContext,
  buildResearchAgentLearningPromptBlock,
  computeSearchSystemRatingSummary,
} from './search-learning';
import {
  contactSummary,
  contactsOf,
  draftTargets,
  messageFor,
  primaryChannel,
  targetForChannel,
} from '../../../components/workspace/format';

const brief: StructuredBrief = {
  structured_brief_version: '1.0',
  project: {
    name: 'Generic creative campaign',
    description: 'Find suitable contributors for a creative project.',
    primary_objective: 'Build a relevant prospect list.',
    secondary_objectives: [],
    success_metrics: ['One evidence-backed prospect'],
  },
  targets: [
    {
      id: 'target-a',
      target_type: 'writers',
      entity_kind: 'person',
      description: 'Writers with a public portfolio.',
      geography_mode: 'specified',
      geography: ['United Kingdom'],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
  ],
  research: {
    required_fields: ['name'],
    preferred_source_types: ['portfolio'],
    evidence_requirements: ['Public source URL'],
    verification_requirements: ['Name must be present in the source'],
    unknown_handling: 'Preserve unknown values.',
  },
  personalization: {
    allowed: [],
    preferred_details: [],
    tone: [],
    avoid: [],
  },
  outreach: {
    objectives: ['Invite suitable contributors'],
    channels: ['email'],
    tone: ['professional'],
    approval_required: true,
  },
  database: {
    fields: [
      {
        name: 'name',
        required: true,
        purpose: 'Identify the prospect',
        expected_source: 'research',
      },
    ],
  },
  human_review: {
    requirements: ['Review the evidence'],
    approval_points: ['Before outreach'],
  },
  constraints: [],
  conflicts: [],
  approximations: [],
  unknowns_requiring_confirmation: [],
};

const searchProvider: SearchProvider = {
  key: 'test-search',
  capabilities: () => ({
    maximumResults: 10,
    supportsDomainFilters: true,
    supportsCategory: true,
  }),
  async search(request) {
    return {
      providerKey: 'test-search',
      providerRequestId: 'search-request-1',
      query: request.query,
      candidates: [
        {
          providerResultId: 'result-1',
          url: 'https://example.com/alex-writer',
          title: 'Alex Writer',
          author: null,
          publishedAt: null,
          text: 'Alex Writer is a UK writer with a public creative portfolio.',
          highlights: [],
          score: 0.9,
        },
      ],
      latencyMs: 1,
      usage: { requests: 1, estimatedCostUsd: 0 },
      warnings: [],
    };
  },
};

const llmProvider: LLMProvider = {
  name: 'test-llm',
  async complete() {
    return JSON.stringify({
      candidates: [
        {
          name: 'Alex Writer',
          organisation: null,
          website: 'https://example.com/alex-writer',
          source_url: 'https://example.com/alex-writer',
          entity_kind: 'person',
        },
      ],
    });
  },
};

test('discovery completes without depending on a developer-specific filesystem path', async () => {
  const target = brief.targets[0];
  assert.ok(target);

  const result = await discoverProspectSeeds({
    brief,
    target,
    desiredCount: 1,
    searchProvider,
    llmProvider,
  });

  assert.equal(result.seeds.length, 1);
  assert.equal(result.seeds[0]?.name, 'Alex Writer');
});

test('buildDiscoveryQuery diversifies search queries across iterations', () => {
  const target = brief.targets[0];
  assert.ok(target);

  const iter0 = buildDiscoveryQuery({ brief, target, iteration: 0 });
  const iter1 = buildDiscoveryQuery({ brief, target, iteration: 1 });
  const iter2 = buildDiscoveryQuery({ brief, target, iteration: 2 });
  const iter4 = buildDiscoveryQuery({ brief, target, iteration: 4 });

  // Iteration 0 uses direct target & geography
  assert.ok(iter0.query.includes('writers'));
  assert.equal(iter0.category, 'people');

  // Iteration 1 switches to directory/roster search and relaxes category
  assert.ok(iter1.query.includes('directory roster'));
  assert.equal(iter1.category, undefined);

  // Queries across iterations are distinct to avoid duplicate web results
  assert.notEqual(iter0.query, iter1.query);
  assert.notEqual(iter1.query, iter2.query);
  assert.notEqual(iter0.query, iter4.query);
});

test('organisation contact discovery builds team and LinkedIn people queries', () => {
  const orgTarget = {
    ...brief.targets[0]!,
    entity_kind: 'organisation' as const,
    target_type: 'universities',
  };
  assert.equal(isOrganisationProspect({ name: 'Bristol University', entity_kind: 'organisation' }, orgTarget), true);
  assert.equal(isOrganisationProspect({ name: 'Alex Writer', entity_kind: 'person' }, orgTarget), false);

  const queries = buildContactQueries(
    { name: 'Bristol University', entity_kind: 'organisation' },
    ['partnerships manager', 'industry liaison', 'head of film'],
  );
  assert.ok(queries.team.includes('Bristol University'));
  assert.ok(queries.team.includes('partnerships manager'));
  assert.ok(queries.people.includes('at Bristol University'));
});

test('normalizeAndQA keeps verified key contacts and strips unverified ones for organisations', () => {
  const toolText = [
    'SOURCE ID: S1',
    'URL: https://bristol-arts.ac.uk/about/team',
    'TITLE: Bristol Arts University Team',
    'CONTENT: Bristol Arts University media department. Dr Sarah Jenkins is Head of Industry Partnerships (s.jenkins@bristol-arts.ac.uk). Connect on https://www.linkedin.com/in/sarah-jenkins-bristol',
  ].join('\n');

  const { record, qa } = normalizeAndQA(
    {
      name: 'Bristol Arts University',
      entity_kind: 'organisation',
      identity_verified: true,
      websites: [{ url: 'https://bristol-arts.ac.uk/about/team', type: 'company', title: 'Bristol Arts University' }],
      social_profiles: [],
      public_contact: [],
      key_contacts: [
        {
          name: 'Dr Sarah Jenkins',
          role: 'Head of Industry Partnerships',
          department: 'Media Department',
          email: 's.jenkins@bristol-arts.ac.uk',
          linkedin_url: 'https://www.linkedin.com/in/sarah-jenkins-bristol',
          phone: null,
          relevance: 'Leads external industry partnerships for the media faculty.',
          source_ids: ['S1'],
          confidence: 'verified',
        },
        {
          name: 'Invented Person',
          role: 'Director',
          department: null,
          email: 'fake@bristol-arts.ac.uk',
          linkedin_url: null,
          phone: null,
          relevance: 'Hallucinated contact',
          source_ids: ['S1'],
          confidence: 'verified',
        },
      ],
      evidence: [
        {
          claim: 'Dr Sarah Jenkins is Head of Industry Partnerships at Bristol Arts University.',
          field: 'contacts',
          sources: ['S1'],
          confidence: 'verified',
          quote: 'Dr Sarah Jenkins is Head of Industry Partnerships (s.jenkins@bristol-arts.ac.uk).',
        },
      ],
      sources: [
        {
          id: 'S1',
          url: 'https://bristol-arts.ac.uk/about/team',
          title: 'Bristol Arts University Team',
          type: 'official website',
        },
      ],
      fit_score: 85,
      fit_rationale: 'Strong fit with verified partnership lead.',
      summary: 'Bristol Arts University has a dedicated industry partnerships lead.',
      confidence: 'high',
    },
    {
      projectId: 'proj-1',
      targetId: 'target-a',
      targetType: 'universities',
      seed: { name: 'Bristol Arts University', entity_kind: 'organisation' },
      seen: [
        { url: 'https://bristol-arts.ac.uk/about/team', title: 'Bristol Arts University Team', via: 'page' },
        { url: 'https://www.linkedin.com/in/sarah-jenkins-bristol', title: 'Sarah Jenkins LinkedIn', via: 'search' },
      ],
      pages: [{ url: 'https://bristol-arts.ac.uk/about/team', text: toolText }],
      toolText,
      matchedProspectId: null,
      relationshipStatus: null,
    },
  );

  assert.equal(record.key_contacts?.length, 1);
  assert.equal(record.key_contacts?.[0]?.name, 'Dr Sarah Jenkins');
  assert.equal(record.key_contacts?.[0]?.email, 's.jenkins@bristol-arts.ac.uk');
  assert.equal(record.key_contacts?.[0]?.linkedin_url, 'https://www.linkedin.com/in/sarah-jenkins-bristol');
  // Since a verified key contact has email & LinkedIn, 'contact' should not be flagged as unknown
  assert.equal(record.unknowns.some((u) => u.field === 'contact'), false);
  // And the invented person triggered an unverified_key_contact warning
  assert.equal(qa.issues.some((i) => i.code === 'unverified_key_contact'), true);
});

test('resolveResearchSourcePreferences maps social labels and domain filters without duplicating default LinkedIn', () => {
  const defaultPrefs = resolveResearchSourcePreferences({
    ...brief,
    research: {
      ...brief.research,
      preferred_source_types: ['Official websites', 'LinkedIn', 'Industry directories'],
    },
  });
  assert.deepEqual(defaultPrefs.extraSourceDomains, []);

  const customPrefs = resolveResearchSourcePreferences({
    ...brief,
    research: {
      ...brief.research,
      preferred_source_types: ['Facebook', 'Twitter', 'Insta', 'Substack'],
      search_settings: {
        keywords: ['creative writers'],
        excluded_keywords: [],
        preferred_domains: ['https://www.goodreads.com/author/list'],
        excluded_domains: ['https://www.spam-directory.example/path'],
        default_result_limit: 10,
      },
    },
  });

  assert.deepEqual(customPrefs.excludedDomains, ['spam-directory.example']);
  assert.deepEqual(customPrefs.preferredDomains, ['goodreads.com']);
  assert.ok(customPrefs.extraSourceDomains.includes('facebook.com'));
  assert.ok(customPrefs.extraSourceDomains.includes('x.com'));
  assert.ok(customPrefs.extraSourceDomains.includes('twitter.com'));
  assert.ok(customPrefs.extraSourceDomains.includes('instagram.com'));
  assert.ok(customPrefs.extraSourceDomains.includes('substack.com'));
  assert.ok(customPrefs.extraSourceDomains.includes('goodreads.com'));
  assert.deepEqual(
    customPrefs.requestedSocialPlatforms.sort(),
    ['facebook', 'goodreads', 'instagram', 'substack', 'x'].sort(),
  );
});

test('discoverProspectSeeds keeps category=people primary search and adds parallel open-web search for requested socials', async () => {
  const recordedRequests: SearchRequest[] = [];
  const briefWithSocials: StructuredBrief = {
    ...brief,
    research: {
      ...brief.research,
      preferred_source_types: ['LinkedIn', 'Facebook', 'Twitter', 'Instagram'],
      search_settings: {
        keywords: ['literary fiction'],
        excluded_keywords: [],
        preferred_domains: ['substack.com'],
        excluded_domains: ['AggregatorSpam.com'],
        default_result_limit: 10,
      },
    },
  };

  const recordingSearch: SearchProvider = {
    key: 'recording-search',
    capabilities: () => ({
      maximumResults: 25,
      supportsDomainFilters: true,
      supportsCategory: true,
    }),
    async search(req) {
      recordedRequests.push(req);
      // Simulate Exa's strict rule: excludeDomains is forbidden when category is set
      if (req.category && req.excludeDomains.length > 0) {
        throw new Error('Exa does not support excludeDomains with the people or company category.');
      }
      if (req.category === 'people') {
        return {
          providerKey: 'recording-search',
          providerRequestId: 'req-people',
          query: req.query,
          candidates: [
            {
              providerResultId: 'p1',
              url: 'https://www.linkedin.com/in/maya-lin-writer',
              title: 'Maya Lin - Author',
              author: null,
              publishedAt: null,
              text: 'Maya Lin is a UK fiction writer.',
              highlights: [],
              score: 0.92,
            },
          ],
          latencyMs: 12,
          usage: { requests: 1, estimatedCostUsd: 0.005 },
          warnings: [],
        };
      }
      return {
        providerKey: 'recording-search',
        providerRequestId: 'req-open-web',
        query: req.query,
        candidates: [
          {
            providerResultId: 's1',
            url: 'https://www.instagram.com/lena_writes_uk',
            title: 'Lena Writes (@lena_writes_uk)',
            author: null,
            publishedAt: null,
            text: 'UK novelist and essayist.',
            highlights: [],
            score: 0.88,
          },
          {
            providerResultId: 'excluded1',
            url: 'https://sub.aggregatorspam.com/profile/blocked',
            title: 'Blocked Directory Entry',
            author: null,
            publishedAt: null,
            text: 'Should be filtered out.',
            highlights: [],
            score: 0.5,
          },
        ],
        latencyMs: 18,
        usage: { requests: 1, estimatedCostUsd: 0.005 },
        warnings: [],
      };
    },
  };

  let capturedSearchResultsJson = '';
  const dualExtractorLlm: LLMProvider = {
    name: 'dual-llm',
    async complete(params) {
      capturedSearchResultsJson = params.user;
      return JSON.stringify({
        candidates: [
          {
            name: 'Maya Lin',
            organisation: null,
            website: null,
            source_url: 'https://www.linkedin.com/in/maya-lin-writer',
            entity_kind: 'person',
          },
          {
            name: 'Lena Writes',
            organisation: null,
            website: 'https://www.instagram.com/lena_writes_uk',
            source_url: 'https://www.instagram.com/lena_writes_uk',
            entity_kind: 'person',
          },
        ],
      });
    },
  };

  const result = await discoverProspectSeeds({
    brief: briefWithSocials,
    target: briefWithSocials.targets[0]!,
    desiredCount: 5,
    searchProvider: recordingSearch,
    llmProvider: dualExtractorLlm,
    iteration: 0,
  });

  assert.equal(recordedRequests.length, 2);
  const peopleCall = recordedRequests.find((r) => r.category === 'people');
  const openWebCall = recordedRequests.find((r) => r.category === undefined);
  assert.ok(peopleCall);
  assert.deepEqual(peopleCall.excludeDomains, []);
  assert.ok(openWebCall);
  assert.ok(openWebCall.includeDomains.includes('instagram.com'));
  assert.ok(openWebCall.includeDomains.includes('facebook.com'));
  assert.ok(openWebCall.includeDomains.includes('x.com'));
  assert.ok(openWebCall.includeDomains.includes('substack.com'));
  assert.deepEqual(openWebCall.excludeDomains, ['aggregatorspam.com']);

  // Excluded domain never reaches the LLM extractor
  assert.equal(capturedSearchResultsJson.includes('aggregatorspam.com'), false);
  assert.equal(result.seeds.length, 2);
  assert.deepEqual(result.requestIds, ['req-people', 'req-open-web']);
});

test('runResearchAgent searches requested social domains and QA preserves Instagram, X and Facebook links with auto-attributed sources', async () => {
  const recordedRequests: SearchRequest[] = [];
  const socialBrief: StructuredBrief = {
    ...brief,
    research: {
      ...brief.research,
      preferred_source_types: ['Facebook', 'Twitter', 'Instagram'],
      search_settings: {
        keywords: ['writers'],
        excluded_keywords: [],
        preferred_domains: [],
        excluded_domains: ['blocked-site.org'],
        default_result_limit: 10,
      },
    },
  };

  const socialSearchProvider: SearchProvider = {
    key: 'social-search',
    capabilities: () => ({
      maximumResults: 10,
      supportsDomainFilters: true,
      supportsCategory: true,
    }),
    async search(req) {
      recordedRequests.push(req);
      if (req.includeDomains.length > 0) {
        return {
          providerKey: 'social-search',
          providerRequestId: 'req-socials',
          query: req.query,
          candidates: [
            {
              providerResultId: 'ig-1',
              url: 'https://www.instagram.com/clara_novelist',
              title: 'Clara Novelist (@clara_novelist) • Instagram',
              author: null,
              publishedAt: null,
              text: 'Clara Novelist — Literary author based in London.',
              highlights: [],
              score: 0.91,
            },
            {
              providerResultId: 'x-1',
              url: 'https://x.com/clara_novelist',
              title: 'Clara Novelist (@clara_novelist) / X',
              author: null,
              publishedAt: null,
              text: 'Clara Novelist writes fiction in London.',
              highlights: [],
              score: 0.89,
            },
            {
              providerResultId: 'fb-1',
              url: 'https://www.facebook.com/claranovelistauthor',
              title: 'Clara Novelist Author | Facebook',
              author: null,
              publishedAt: null,
              text: 'Official author page of Clara Novelist.',
              highlights: [],
              score: 0.86,
            },
          ],
          latencyMs: 15,
          usage: { requests: 1, estimatedCostUsd: 0.005 },
          warnings: [],
        };
      }
      return {
        providerKey: 'social-search',
        providerRequestId: 'req-main',
        query: req.query,
        candidates: [
          {
            providerResultId: 'web-1',
            url: 'https://claranovelist.co.uk/about',
            title: 'About Clara Novelist',
            author: null,
            publishedAt: null,
            text: 'Clara Novelist is a London-based author of three novels.',
            highlights: [],
            score: 0.95,
          },
        ],
        latencyMs: 10,
        usage: { requests: 1, estimatedCostUsd: 0.005 },
        warnings: [],
      };
    },
  };

  const analystLlm: LLMProvider = {
    name: 'analyst-llm',
    async complete() {
      return JSON.stringify({
        name: 'Clara Novelist',
        entity_kind: 'person',
        identity_verified: true,
        role: 'Novelist',
        organisation: null,
        country: 'United Kingdom',
        location: 'London',
        websites: [{ url: 'https://claranovelist.co.uk/about', type: 'author', title: 'About Clara Novelist' }],
        // Deliberately test platform normalization ('twitter') and missing source_ids + public_contact promotion!
        social_profiles: [
          {
            platform: 'instagram',
            profile_url: 'https://www.instagram.com/clara_novelist',
            username: 'clara_novelist',
            display_name: 'Clara Novelist',
            verified_status: false,
            confidence: 'verified',
            source_ids: [],
          },
          {
            platform: 'twitter',
            profile_url: 'https://x.com/clara_novelist',
            username: 'clara_novelist',
            display_name: 'Clara Novelist',
            verified_status: false,
            confidence: 'likely',
            source_ids: [],
          },
        ],
        public_contact: [
          {
            kind: 'social_profile',
            value: 'https://www.facebook.com/claranovelistauthor',
            is_professional: true,
            source_ids: [],
            confidence: 'likely',
          },
        ],
        key_contacts: [],
        background: ['London-based author of three novels'],
        work_and_projects: [],
        achievements: [],
        industry_activity: [],
        criteria: [],
        evidence: [
          {
            claim: 'Clara Novelist is a London-based author of three novels.',
            field: 'role',
            sources: ['S1'],
            confidence: 'verified',
            quote: 'Clara Novelist is a London-based author of three novels.',
          },
        ],
        sources: [
          {
            id: 'S1',
            url: 'https://claranovelist.co.uk/about',
            title: 'About Clara Novelist',
            type: 'official website',
          },
        ],
        unknowns: [],
        contradictions: [],
        fit_score: 78,
        fit_rationale: 'Verified UK novelist with active public social channels.',
        summary: 'Clara Novelist is a London-based fiction author.',
        confidence: 'medium',
      });
    },
  };

  const entry = await runResearchAgent({
    projectId: 'proj-social',
    brief: socialBrief,
    seed: { name: 'Clara Novelist', entity_kind: 'person' },
    store: new InMemoryStore({
      lunim: [],
      projects: [],
      prospects: [],
      relationships: [],
      decisions: [],
      learnings: [],
    }),
    searchProvider: socialSearchProvider,
    llmProvider: analystLlm,
  });

  // Both main search and requested-sources search executed with excluded_domains applied
  assert.equal(recordedRequests.length, 2);
  assert.deepEqual(recordedRequests[0]?.excludeDomains, ['blocked-site.org']);
  assert.ok(recordedRequests[1]?.includeDomains.includes('instagram.com'));
  assert.ok(recordedRequests[1]?.includeDomains.includes('x.com'));
  assert.ok(recordedRequests[1]?.includeDomains.includes('facebook.com'));

  // Schema passed without errors; Instagram, X, and promoted Facebook are all preserved
  assert.equal(entry.qa.issues.some((i) => i.code === 'schema_invalid'), false);
  const platforms = entry.record.social_profiles.map((p) => p.platform);
  assert.deepEqual(platforms, ['instagram', 'x', 'facebook']);
  assert.equal(entry.record.unknowns.some((u) => u.field === 'contact'), false);

  // Verify UI contact & outreach helpers expose separate tabs sharing one short DM
  const contacts = contactsOf(entry);
  assert.equal(contacts.extraSocials.length, 3);
  assert.equal(contactSummary(entry), 'Instagram +3...');

  const draft: PersonalizationEntry = {
    personalization_version: '1.0',
    record_id: entry.record.record_id,
    project_id: 'proj-social',
    prospect_name: 'Clara Novelist',
    target_type: 'writers',
    batch_id: null,
    batch_number: null,
    status: 'draft',
    strategy: null,
    copy: {
      subject_lines: [{ text: 'Creative writing project', style: 'direct' }],
      email_body: 'Dear Clara,\n\nFull email pitch here.\n\nBest,\nAlex',
      alternative_opening: null,
      linkedin_message: 'Hi Clara, loved your London novels — would you be open to a quick note on our literary project?',
      follow_up_body: 'Hi Clara, just following up briefly.',
      hook_usage: 'Referenced London novels.',
    },
    ai_copy: null,
    edited_by_human: false,
    qa: null,
    auto_revisions: 0,
    models: { strategist: 'test', writer: 'test' },
    timings_ms: { strategist: 1, writer: 1 },
    generated_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    reviewed_at: null,
    reviewer_note: null,
    error: null,
    candidate_contacts: {
      emails: [],
      linkedin_urls: [],
      websites: ['https://claranovelist.co.uk/about'],
      phones: [],
      social_profiles: entry.record.social_profiles.map((s) => ({ platform: s.platform, url: s.profile_url })),
    },
  };

  const targets = draftTargets(draft, entry);
  assert.equal(targets.extraSocials.length, 3);
  assert.equal(primaryChannel(draft, entry), 'instagram');
  assert.equal(targetForChannel(targets, 'instagram'), 'https://www.instagram.com/clara_novelist');
  assert.equal(targetForChannel(targets, 'x'), 'https://x.com/clara_novelist');
  assert.equal(targetForChannel(targets, 'facebook'), 'https://www.facebook.com/claranovelistauthor');

  // Every social tab shares the same concise short message
  const sharedDm = messageFor(draft, 'linkedin');
  assert.equal(messageFor(draft, 'instagram'), sharedDm);
  assert.equal(messageFor(draft, 'x'), sharedDm);
  assert.equal(messageFor(draft, 'facebook'), sharedDm);
});

test('normalizeAndQA scales fractional and 1-10 fit scores correctly', () => {
  const toolText = 'SOURCE ID: S1\nURL: https://example.com/about\nTITLE: About\nCONTENT: Jane Doe is an award-winning poet.';
  const baseCtx = {
    projectId: 'proj-1',
    targetId: 't-1',
    targetType: 'authors',
    seed: { name: 'Jane Doe', entity_kind: 'person' as const },
    seen: [{ url: 'https://example.com/about', title: 'About', via: 'page' as const }],
    pages: [{ url: 'https://example.com/about', text: toolText }],
    toolText,
    matchedProspectId: null,
    relationshipStatus: null,
  };
  const baseDraft = {
    name: 'Jane Doe',
    entity_kind: 'person',
    identity_verified: true,
    websites: [{ url: 'https://example.com/about', type: 'personal', title: 'About' }],
    evidence: [
      { claim: 'Jane Doe is a poet', field: 'role', sources: ['S1'], confidence: 'verified', quote: 'award-winning poet' },
      { claim: 'Published author', field: 'achievements', sources: ['S1'], confidence: 'verified', quote: 'award-winning poet' },
    ],
    sources: [{ id: 'S1', url: 'https://example.com/about', title: 'About', type: 'official website' }],
    confidence: 'high',
  };

  // Case 1: Decimal fraction 0.85 -> 85
  const res1 = normalizeAndQA({ ...baseDraft, fit_score: 0.85 }, baseCtx);
  assert.equal(res1.record.fit?.score, 85);
  assert.equal(res1.record.fit?.band, 'highly_relevant');

  // Case 2: 1-10 scale: 8 -> 80
  const res2 = normalizeAndQA({ ...baseDraft, fit_score: 8 }, baseCtx);
  assert.equal(res2.record.fit?.score, 80);
  assert.equal(res2.record.fit?.band, 'strong');

  // Case 3: Prompt template default 0 with positive criteria met -> recalibrated
  const res3 = normalizeAndQA(
    {
      ...baseDraft,
      fit_score: 0,
      criteria: [
        { criterion: 'Published UK Poet', status: 'met', sources: ['S1'] },
      ],
    },
    baseCtx,
  );
  assert.equal(res3.record.fit?.score, 85);
  assert.equal(res3.record.fit?.band, 'highly_relevant');

  // Case 4: Genuinely irrelevant prospect with no criteria met -> stays 0 / irrelevant
  const res4 = normalizeAndQA(
    {
      ...baseDraft,
      fit_score: 0,
      criteria: [
        { criterion: 'Published UK Poet', status: 'not_met', sources: ['S1'] },
      ],
    },
    baseCtx,
  );
  assert.equal(res4.record.fit?.score, 0);
  assert.equal(res4.record.fit?.band, 'irrelevant');

  // Case 5: Model penalised prospect for missing contact info despite criteria being met -> recalibrated
  const res5 = normalizeAndQA(
    {
      ...baseDraft,
      fit_score: 0,
      fit_rationale: 'No contact information available to reach out for submissions.',
      criteria: [
        { criterion: 'Published authors active in online writing communities', status: 'met', sources: ['S1'] },
      ],
    },
    baseCtx,
  );
  assert.equal(res5.record.fit?.score, 85);
  assert.equal(res5.record.fit?.band, 'highly_relevant');
  assert.match(res5.record.fit?.rationale || '', /Matches qualification criteria/);
  assert.doesNotMatch(res5.record.fit?.rationale || '', /No contact information/);
});

test('1-10 lead ratings compute MARCOM Search System Score and train next discovery & research prompts', async () => {
  const target = brief.targets[0]!;
  const makeRatedEntry = (
    id: string,
    name: string,
    role: string,
    org: string,
    rating: number,
    note: string,
  ) =>
    ({
      record: {
        research_record_version: '1.1' as const,
        record_id: id,
        project_id: 'proj-1',
        brief_target_id: target.id,
        identity: { name, entity_kind: 'person' as const, identity_verified: true },
        target_type: target.target_type,
        role,
        organisation: org,
        country: 'United Kingdom',
        location: 'London, UK',
        websites: [{ url: `https://${id}.co.uk`, type: 'author' as const, title: name }],
        social_profiles: [],
        public_contact: [],
        background: [],
        work_and_projects: ['Published award-winning novel'],
        achievements: [],
        industry_activity: [],
        qualification_assessment: [],
        reason_for_relevance: note,
        fit: { score: rating * 10, band: rating >= 7 ? ('highly_relevant' as const) : ('weak' as const), rationale: note },
        summary: note,
        evidence: [],
        sources: [],
        unknowns: [],
        contradictions: [],
        research_confidence: 'high' as const,
        matched_prospect_id: null,
        researched_at: new Date().toISOString(),
        research_agent_version: '1.0',
      },
      seed: { name, role, organisation: org },
      qa: { status: 'passed' as const, issues: [] },
      relationship_status: null,
      lead_status: rating >= 7 ? ('sent' as const) : ('rejected' as const),
      lead_rating: rating,
      model: 'test',
      searches: [],
      search_provider: 'test',
      search_request_ids: [],
      search_usage: { requests: 1, estimated_cost_usd: 0, latency_ms: 1 },
      search_warnings: [],
      review: {
        project_id: 'proj-1',
        record_id: id,
        status: rating >= 7 ? ('shortlisted' as const) : ('rejected' as const),
        note,
        rating,
        reviewed_at: new Date().toISOString(),
        reviewed_by: 'user',
      },
    });

  const highLead = makeRatedEntry(
    'rec-high',
    'Clara Literary',
    'Literary Fiction Author',
    'Penguin UK',
    9,
    'Published literary fiction novelist with active UK readership',
  );
  const lowLead = makeRatedEntry(
    'rec-low',
    'Bob Technical',
    'Corporate Ghostwriter',
    'B2B Manuals Ltd',
    2,
    'Only writes B2B technical manuals, not creative literature',
  );

  const summary = computeSearchSystemRatingSummary([highLead, lowLead], target.target_type);
  assert.equal(summary.ratedCount, 2);
  assert.equal(summary.averageRating, 5.5);
  assert.equal(summary.highFitCount, 1);
  assert.equal(summary.lowFitCount, 1);
  assert.equal(summary.positiveExemplars[0]?.name, 'Clara Literary');
  assert.equal(summary.negativeExemplars[0]?.name, 'Bob Technical');

  // Next discovery query incorporates learned positive role from 9/10 rated lead
  const learnedQuery = buildDiscoveryQuery({
    brief,
    target,
    iteration: 0,
    existingEntries: [highLead, lowLead],
  });
  assert.match(learnedQuery.query, /Literary Fiction Author/);

  // Discovery LLM prompt includes positive (7-10) and negative (1-4) exemplars
  const promptCtx = buildDiscoveryLearningPromptContext(summary);
  assert.ok(promptCtx);
  assert.equal(promptCtx.find_more_like_these_high_rated_leads?.[0]?.name, 'Clara Literary');
  assert.equal(promptCtx.avoid_leads_similar_to_these_low_rated_leads?.[0]?.name, 'Bob Technical');

  // Research Agent prompt block includes both positive and negative rating guidance
  const agentBlock = buildResearchAgentLearningPromptBlock([highLead, lowLead], target.target_type);
  assert.ok(agentBlock);
  assert.match(agentBlock, /\[9\/10\] Clara Literary/);
  assert.match(agentBlock, /\[2\/10\] Bob Technical/);
});

test('granular 1–10 lead rating scale assigns distinct weights/directives per score and never collapses 1 vs 3 or 5 vs 7 vs 10', async () => {
  const { LEAD_RATING_SCALE, LEAD_RATING_SCORES } = await import('../../research/rating-scale');

  // Every integer 1..10 has a unique label, unique agentDirective, and strictly increasing weight
  const labels = new Set<string>();
  const directives = new Set<string>();
  for (let i = 0; i < LEAD_RATING_SCORES.length; i += 1) {
    const score = LEAD_RATING_SCORES[i]!;
    const def = LEAD_RATING_SCALE[score];
    labels.add(def.label);
    directives.add(def.agentDirective);
    if (i > 0) {
      const prev = LEAD_RATING_SCALE[LEAD_RATING_SCORES[i - 1]!];
      assert.ok(def.weight > prev.weight, `Weight for ${score} must strictly exceed weight for ${prev.score}`);
    }
  }
  assert.equal(labels.size, 10, 'All 10 rating steps must have distinct labels');
  assert.equal(directives.size, 10, 'All 10 rating steps must have distinct AI directives');
  assert.notEqual(LEAD_RATING_SCALE[1].agentDirective, LEAD_RATING_SCALE[3].agentDirective);
  assert.notEqual(LEAD_RATING_SCALE[5].agentDirective, LEAD_RATING_SCALE[7].agentDirective);
  assert.notEqual(LEAD_RATING_SCALE[8].agentDirective, LEAD_RATING_SCALE[10].agentDirective);

  const target = brief.targets[0]!;
  const makeEntry = (id: string, name: string, role: string, rating: number, note: string) => ({
    record: {
      research_record_version: '1.1' as const,
      record_id: id,
      project_id: 'proj-granular',
      brief_target_id: target.id,
      target_type: target.target_type,
      identity: { name, entity_kind: 'person' as const, identity_verified: true },
      role,
      organisation: `${name} Org`,
      country: 'UK',
      location: 'London',
      websites: [],
      social_profiles: [],
      public_contact: [],
      key_contacts: [],
      background: [],
      work_and_projects: [],
      achievements: [],
      industry_activity: [],
      reason_for_relevance: note,
      qualification_assessment: [],
      evidence: [],
      sources: [],
      unknowns: [],
      contradictions: [],
      fit: { score: rating * 10, band: rating >= 7 ? ('highly_relevant' as const) : ('weak' as const), rationale: note },
      summary: note,
      research_confidence: 'high' as const,
      matched_prospect_id: null,
      researched_at: '2026-12-07T00:00:00.000Z',
      research_agent_version: '1.0',
    },
    seed: { name, role },
    qa: { status: 'passed' as const, issues: [] },
    relationship_status: null,
    lead_status: rating >= 6 ? ('sent' as const) : ('rejected' as const),
    lead_rating: rating,
    model: 'test',
    searches: [],
    search_provider: 'test',
    search_request_ids: [],
    search_usage: { requests: 1, estimated_cost_usd: 0, latency_ms: 1 },
    search_warnings: [],
    review: {
      project_id: 'proj-granular',
      record_id: id,
      status: rating >= 6 ? ('shortlisted' as const) : ('rejected' as const),
      note,
      rating,
      reviewed_at: '2026-12-07T00:00:00.000Z',
      reviewed_by: 'user',
    },
  });

  const entries = [
    makeEntry('r-1', 'Banned Spam', 'SEO Agency', 1, 'Never target SEO agencies'),
    makeEntry('r-3', 'Rare Exception', 'Commercial Magazine Editor', 3, 'Usually wrong fit unless indie poetry column'),
    makeEntry('r-5', 'Borderline Filler', 'General Blogger', 5, 'Minimum viable secondary lead'),
    makeEntry('r-10', 'Gold Benchmark', 'Independent Poetry Press Founder', 10, 'Exact ideal match'),
  ];

  const summary = computeSearchSystemRatingSummary(entries, target.target_type);
  const discoveryCtx = buildDiscoveryLearningPromptContext(summary);
  assert.ok(discoveryCtx);
  assert.equal(discoveryCtx.rated_lead_signals.length, 4, 'All individual rated leads across 1–10 must be preserved');

  const sig1 = discoveryCtx.rated_lead_signals.find((s) => s.score === 1);
  const sig3 = discoveryCtx.rated_lead_signals.find((s) => s.score === 3);
  const sig5 = discoveryCtx.rated_lead_signals.find((s) => s.score === 5);
  const sig10 = discoveryCtx.rated_lead_signals.find((s) => s.score === 10);
  assert.ok(sig1 && sig3 && sig5 && sig10);
  assert.match(sig1.directive, /HARD EXCLUDE/i);
  assert.match(sig3.directive, /~90% of the time/i);
  assert.match(sig5.directive, /BORDERLINE ACCEPTABLE/i);
  assert.match(sig10.directive, /IDEAL BENCHMARK/i);

  const researchBlock = buildResearchAgentLearningPromptBlock(entries, target.target_type);
  assert.ok(researchBlock);
  assert.match(researchBlock, /\[10\/10\] Gold Benchmark/);
  assert.match(researchBlock, /\[5\/10\] Borderline Filler/);
  assert.match(researchBlock, /\[3\/10\] Rare Exception/);
  assert.match(researchBlock, /\[1\/10\] Banned Spam/);
  assert.match(researchBlock, /1 != 3/);
});
