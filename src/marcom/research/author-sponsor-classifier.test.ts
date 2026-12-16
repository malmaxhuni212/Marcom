import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMProvider } from '@/marcom/llm/provider';
import {
  normalizeCategoryKey,
  PersonalizationSettingsSchema,
} from '@/marcom/schemas/personalization';
import type { ResearchEntry } from '@/marcom/schemas/research-record';
import { StructuredBriefSchema, type StructuredBrief } from '@/marcom/schemas/structured-brief';
import type { LeadStatus } from './status';
import {
  areTargetsSeparatedIntoAuthorsAndSponsors,
  AUTHORS_TARGET_ID,
  AUTHORS_TARGET_LABEL,
  buildAuthorsAndSponsorsBrief,
  classifyAuthorOrSponsor,
  classifyProspectsWithAiRefinement,
  computeCampaignAnalytics,
  PUBLISHING_ORGS_TARGET_ID,
  PUBLISHING_ORGS_TARGET_LABEL,
  remapCategoryTemplatesForAuthorsSponsors,
  SPONSORS_TARGET_ID,
  SPONSORS_TARGET_LABEL,
  isMayaOrEntrantsCampaign,
} from './author-sponsor-classifier';
import { resolveProjectTargetForEntry } from './target-matching';

interface FixtureOptions {
  recordId: string;
  name: string;
  entityKind?: 'person' | 'organisation';
  role?: string | null;
  organisation?: string | null;
  targetId?: string;
  targetType?: string;
  summary?: string;
  email?: string | null;
  leadStatus?: LeadStatus;
  relationshipStatus?: 'contacted' | 'engaged' | 'qualified' | null;
  workAndProjects?: string[];
  keyContactsCount?: number;
}

function makeProspect(opts: FixtureOptions): ResearchEntry {
  const keyContacts = Array.from({ length: opts.keyContactsCount ?? 0 }, (_, idx) => ({
    name: `Contact ${idx + 1}`,
    role: 'Head of Partnerships',
    department: 'Partnerships',
    email: `contact${idx + 1}@example.org`,
    linkedin_url: null,
    phone: null,
    relevance: 'Decision maker',
    source_ids: ['s1'],
    confidence: 'verified' as const,
  }));

  return {
    record: {
      research_record_version: '1.1',
      record_id: opts.recordId,
      project_id: 'maya-possible-entrants',
      brief_target_id: opts.targetId ?? 'target-mixed',
      identity: {
        name: opts.name,
        entity_kind: opts.entityKind ?? 'person',
        identity_verified: true,
      },
      target_type: opts.targetType ?? 'Possible Entrants',
      role: opts.role ?? null,
      organisation: opts.organisation ?? null,
      country: 'United Kingdom',
      location: 'London',
      websites: [],
      social_profiles: [],
      public_contact: opts.email
        ? [
            {
              kind: 'email',
              value: opts.email,
              is_professional: true,
              source_ids: ['s1'],
              confidence: 'verified',
            },
          ]
        : [],
      key_contacts: keyContacts,
      background: [],
      work_and_projects: opts.workAndProjects ?? [],
      achievements: [],
      industry_activity: [],
      qualification_assessment: [],
      reason_for_relevance: null,
      fit: { score: 80, band: 'strong', rationale: opts.summary ?? 'Strong campaign alignment.' },
      summary: opts.summary ?? '',
      evidence: [
        {
          claim: 'Verified profile.',
          field: 'identity',
          source_ids: ['s1'],
          quote: null,
          confidence: 'verified',
        },
      ],
      sources: [
        {
          id: 's1',
          url: 'https://example.com',
          title: 'Source',
          source_type: 'official profile',
          retrieved_at: null,
        },
      ],
      unknowns: [],
      contradictions: [],
      research_confidence: 'high',
      matched_prospect_id: null,
      researched_at: '2026-12-01T12:00:00.000Z',
      research_agent_version: 'test',
    },
    seed: {
      name: opts.name,
      entity_kind: opts.entityKind ?? 'person',
      role: opts.role ?? undefined,
      organisation: opts.organisation ?? undefined,
    },
    qa: { status: 'passed', issues: [] },
    lead_status: opts.leadStatus,
    relationship_status: opts.relationshipStatus ?? null,
    model: 'test-model',
    searches: [],
    search_provider: 'perplexity',
    search_request_ids: [],
    search_usage: { requests: 1, estimated_cost_usd: 0, latency_ms: 50 },
    search_warnings: [],
  };
}

function makeMayaBrief(targets: StructuredBrief['targets']): StructuredBrief {
  return StructuredBriefSchema.parse({
    structured_brief_version: '1.0',
    project: {
      name: 'Maya Possible Entrants',
      description: 'Maya Poetry Book Awards 2027 outreach to independent authors and sponsors.',
      primary_objective: 'Grow poetry book entries and secure corporate/foundation sponsors',
      secondary_objectives: ['Acquire indie poetry entrants', 'Secure prize sponsors'],
      success_metrics: ['Entrants submitted', 'Sponsorship deals closed'],
    },
    targets,
    research: {
      required_fields: ['name', 'email'],
      preferred_source_types: ['official website'],
      evidence_requirements: ['Verified public source'],
      verification_requirements: ['Confirm identity'],
      unknown_handling: 'Mark as unknown',
    },
    personalization: {
      allowed: ['Recent published work'],
      preferred_details: ['Poetry titles or CSR initiatives'],
      tone: ['Warm and professional'],
      avoid: ['Generic hype'],
    },
    outreach: {
      objectives: ['Invite entries and sponsorship conversations'],
      channels: ['email'],
      tone: ['Collegial'],
      approval_required: true,
    },
    database: {
      fields: [
        {
          name: 'name',
          required: true,
          purpose: 'Prospect name',
          expected_source: 'research',
        },
      ],
    },
    human_review: {
      requirements: ['Review before sending'],
      approval_points: ['Approve outreach draft'],
    },
    constraints: [],
    conflicts: [],
    approximations: [],
    unknowns_requiring_confirmation: [],
  });
}

test('classifies indie poets/authors vs corporate/foundation/publishing sponsors accurately even in messy buckets', () => {
  const indiePoetInSponsorBucket = makeProspect({
    recordId: 'r-author-1',
    name: 'Clara Vance',
    entityKind: 'person',
    role: null,
    organisation: null,
    targetId: SPONSORS_TARGET_ID,
    targetType: 'Corporate Brands with Arts/Culture CSR',
    summary: 'Creative writer based in Bristol.',
  });

  const pubTechMentioningAuthors = makeProspect({
    recordId: 'r-sponsor-1',
    name: 'IngramSpark Author Services',
    entityKind: 'organisation',
    targetType: 'Publishing Technology & Author Services',
    summary: 'Global publishing platform helping self-published indie authors publish poetry collections and books.',
    keyContactsCount: 2,
  });

  const csrExec = makeProspect({
    recordId: 'r-sponsor-2',
    name: 'David Mercer',
    entityKind: 'person',
    role: 'Head of Brand Partnerships & CSR',
    organisation: 'Waterstones Holdings Ltd',
    targetType: 'Authors & Sponsors',
    summary: 'Leads corporate social responsibility and arts sponsorship initiatives.',
  });

  const misTaggedFoundation = makeProspect({
    recordId: 'r-sponsor-3',
    name: 'Clore Duffield Foundation',
    entityKind: 'person',
    targetType: 'Possible Entrants',
    summary: 'Grant-making philanthropic trust supporting literature and arts funding.',
  });

  const authorRes = classifyAuthorOrSponsor(indiePoetInSponsorBucket);
  assert.equal(authorRes.category, 'authors');
  assert.equal(authorRes.targetId, AUTHORS_TARGET_ID);
  assert.equal(authorRes.entityKind, 'person');
  assert.equal(authorRes.confidence, 'high');
  assert.equal(authorRes.needsUpdate, true);

  const pubTechRes = classifyAuthorOrSponsor(pubTechMentioningAuthors);
  assert.equal(pubTechRes.category, 'sponsors');
  assert.equal(pubTechRes.targetId, SPONSORS_TARGET_ID);
  assert.equal(pubTechRes.entityKind, 'organisation');
  assert.equal(pubTechRes.confidence, 'high');

  const csrRes = classifyAuthorOrSponsor(csrExec);
  assert.equal(csrRes.category, 'sponsors');

  const foundationRes = classifyAuthorOrSponsor(misTaggedFoundation);
  assert.equal(foundationRes.category, 'sponsors');
});

test('respectExistingSeparatedTag preserves saved overrides while fresh analysis re-evaluates', () => {
  const overriddenPerson = makeProspect({
    recordId: 'r-override',
    name: 'Elena Shaw',
    entityKind: 'person',
    role: 'Published Poet',
    targetId: SPONSORS_TARGET_ID,
    targetType: SPONSORS_TARGET_LABEL,
    summary: 'Poet who personally sponsors an annual chapbook prize.',
  });

  const sticky = classifyAuthorOrSponsor(overriddenPerson, { respectExistingSeparatedTag: true });
  assert.equal(sticky.category, 'sponsors');
  assert.equal(sticky.needsUpdate, false);

  const fresh = classifyAuthorOrSponsor(overriddenPerson, { respectExistingSeparatedTag: false });
  assert.equal(fresh.category, 'authors');
});

test('classifyProspectsWithAiRefinement refines ambiguous prospects and tolerates LLM errors', async () => {
  const ambiguous = makeProspect({
    recordId: 'r-ambig',
    name: 'Jordan Blake',
    entityKind: 'person',
    role: 'Head of Partnerships',
    organisation: 'Verse Collective',
    targetType: 'Possible Entrants',
    summary: 'Leads sponsorship partnerships for literary events in Manchester.',
  });

  const mockProvider: LLMProvider = {
    name: 'mock',
    model: 'mock-model',
    async complete() {
      return JSON.stringify({
        items: [
          {
            index: 0,
            category: 'sponsors',
            reason: 'Runs a literary events organisation suited for sponsorship partnership.',
          },
        ],
      });
    },
  };

  const refined = await classifyProspectsWithAiRefinement({
    entries: [ambiguous],
    llmProvider: mockProvider,
  });
  assert.equal(refined[0]?.category, 'sponsors');
  assert.equal(refined[0]?.classifiedBy, 'ai');
  assert.equal(refined[0]?.confidence, 'high');

  const failingProvider: LLMProvider = {
    name: 'failing',
    model: 'failing-model',
    async complete() {
      throw new Error('upstream timeout');
    },
  };

  const fallback = await classifyProspectsWithAiRefinement({
    entries: [ambiguous],
    llmProvider: failingProvider,
  });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]?.classifiedBy, 'deterministic');
});

test('buildAuthorsAndSponsorsBrief consolidates targets and preserves criteria & templates', () => {
  const legacyBrief = makeMayaBrief([
    {
      id: 't-1',
      target_type: 'Independent Poets & Self-Published Authors',
      entity_kind: 'person',
      description: 'Self-published poetry book authors',
      geography_mode: 'specified',
      geography: ['United Kingdom', 'Ireland'],
      qualification_criteria: [
        { text: 'Published a poetry book', origin: 'explicit', needs_operational_definition: false },
      ],
      exclusion_criteria: [],
      priority: 'primary',
    },
    {
      id: 't-2',
      target_type: 'Publishing Technology & Author Services',
      entity_kind: 'organisation',
      description: 'Platforms serving indie authors',
      geography_mode: 'specified',
      geography: ['United Kingdom'],
      qualification_criteria: [
        { text: 'Serves independent authors', origin: 'explicit', needs_operational_definition: false },
      ],
      exclusion_criteria: [],
      priority: 'primary',
    },
    {
      id: 't-3',
      target_type: 'Corporate Brands with Arts/Culture CSR',
      entity_kind: 'organisation',
      description: 'Brands investing in literature CSR',
      geography_mode: 'specified',
      geography: ['United States'],
      qualification_criteria: [
        { text: 'Active arts CSR program', origin: 'inferred', needs_operational_definition: false },
      ],
      exclusion_criteria: [],
      priority: 'secondary',
    },
  ]);

  assert.equal(areTargetsSeparatedIntoAuthorsAndSponsors(legacyBrief), false);

  const separated = StructuredBriefSchema.parse(buildAuthorsAndSponsorsBrief(legacyBrief));
  assert.equal(areTargetsSeparatedIntoAuthorsAndSponsors(separated), true);
  assert.equal(separated.targets.length, 3);
  assert.equal(separated.targets[0]?.id, AUTHORS_TARGET_ID);
  assert.equal(separated.targets[0]?.target_type, AUTHORS_TARGET_LABEL);
  assert.deepEqual(separated.targets[0]?.geography, ['United Kingdom', 'Ireland']);
  assert.equal(separated.targets[1]?.id, SPONSORS_TARGET_ID);
  assert.equal(separated.targets[1]?.target_type, SPONSORS_TARGET_LABEL);
  assert.deepEqual(separated.targets[1]?.geography, ['United States']);
  assert.equal(separated.targets[2]?.id, PUBLISHING_ORGS_TARGET_ID);
  assert.equal(separated.targets[2]?.target_type, PUBLISHING_ORGS_TARGET_LABEL);
  assert.deepEqual(separated.targets[2]?.geography, ['United Kingdom']);

  const settings = PersonalizationSettingsSchema.parse({
    category_templates: {
      publishing_technology_author_services: {
        target_id: 't-2',
        target_type: 'Publishing Technology & Author Services',
        subject_line: 'Partnership & Sponsorship: Maya 2027',
        body: 'Hi [Name], exploring sponsorship.',
        is_custom: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    },
  });
  const remapped = remapCategoryTemplatesForAuthorsSponsors(settings) ?? {};
  const pubKey = normalizeCategoryKey(PUBLISHING_ORGS_TARGET_LABEL);
  assert.equal(remapped[pubKey]?.subject_line, 'Partnership & Sponsorship: Maya 2027');
  assert.equal(remapped[pubKey]?.target_id, PUBLISHING_ORGS_TARGET_ID);
});

test('computeCampaignAnalytics tracks Found and Emails Sent per category accurately', () => {
  const brief = makeMayaBrief([
    {
      id: AUTHORS_TARGET_ID,
      target_type: AUTHORS_TARGET_LABEL,
      entity_kind: 'person',
      description: 'Poets and writers',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
    {
      id: SPONSORS_TARGET_ID,
      target_type: SPONSORS_TARGET_LABEL,
      entity_kind: 'organisation',
      description: 'Brands and trusts',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
    {
      id: PUBLISHING_ORGS_TARGET_ID,
      target_type: PUBLISHING_ORGS_TARGET_LABEL,
      entity_kind: 'organisation',
      description: 'Book publishers and presses',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
  ]);

  const research: ResearchEntry[] = [
    makeProspect({
      recordId: 'a1',
      name: 'Alice Poet',
      entityKind: 'person',
      role: 'Poet',
      targetId: AUTHORS_TARGET_ID,
      targetType: AUTHORS_TARGET_LABEL,
      email: 'alice@poet.example',
      leadStatus: 'sent',
      relationshipStatus: 'contacted',
    }),
    makeProspect({
      recordId: 'a2',
      name: 'Ben Writer',
      entityKind: 'person',
      role: 'Author',
      targetId: AUTHORS_TARGET_ID,
      targetType: AUTHORS_TARGET_LABEL,
      email: 'ben@writer.example',
      leadStatus: 'engaged',
      relationshipStatus: 'engaged',
    }),
    makeProspect({
      recordId: 'a3',
      name: 'Cara Verse',
      entityKind: 'person',
      role: 'Indie Author',
      targetId: AUTHORS_TARGET_ID,
      targetType: AUTHORS_TARGET_LABEL,
      leadStatus: 'personalized',
    }),
    makeProspect({
      recordId: 's1',
      name: 'Arts Foundation UK',
      entityKind: 'organisation',
      targetId: SPONSORS_TARGET_ID,
      targetType: SPONSORS_TARGET_LABEL,
      email: 'grants@artsfoundation.example',
      leadStatus: 'qualified',
      relationshipStatus: 'qualified',
    }),
    makeProspect({
      recordId: 'p1',
      name: 'Penguin Publishing Group',
      entityKind: 'organisation',
      targetId: PUBLISHING_ORGS_TARGET_ID,
      targetType: PUBLISHING_ORGS_TARGET_LABEL,
      email: 'partners@penguin.example',
      leadStatus: 'to_review',
    }),
  ];

  const summary = computeCampaignAnalytics({
    projectName: 'Maya Possible Entrants',
    brief,
    research,
  });

  assert.equal(summary.totalFound, 5);
  assert.equal(summary.totalEmailsSent, 3); // 1 sent + 1 engaged + 1 qualified
  assert.equal(summary.totalSentOnly, 1);
  assert.equal(summary.totalEngaged, 1);
  assert.equal(summary.totalQualified, 1);
  assert.equal(summary.totalPersonalized, 1);
  assert.equal(summary.totalToReview, 1);
  assert.equal(summary.sendRatePct, 60);
  assert.equal(summary.responseRatePct, 67);

  assert.equal(summary.authorsVsSponsors.isApplicable, true);
  assert.equal(summary.authorsVsSponsors.targetsSeparated, true);
  assert.equal(summary.authorsVsSponsors.needsDatabaseSync, false);
  assert.equal(summary.authorsVsSponsors.authors.found, 3);
  assert.equal(summary.authorsVsSponsors.authors.emailsSent, 2);
  assert.equal(summary.authorsVsSponsors.authors.personalized, 1);
  assert.equal(summary.authorsVsSponsors.sponsors.found, 1);
  assert.equal(summary.authorsVsSponsors.sponsors.emailsSent, 1);
  assert.equal(summary.authorsVsSponsors.sponsors.qualified, 1);
  assert.equal(summary.authorsVsSponsors.publishingOrganisations.found, 1);
  assert.equal(summary.authorsVsSponsors.publishingOrganisations.toReview, 1);
});

test('unseparated messy campaign re-classifies person prospects as Authors and publishers as Publishing Organisations', () => {
  const messyBrief = makeMayaBrief([
    {
      id: AUTHORS_TARGET_ID,
      target_type: 'Publishing Technology & Author Services',
      entity_kind: 'organisation',
      description: 'Legacy target 1',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
    {
      id: SPONSORS_TARGET_ID,
      target_type: 'Corporate Brands with Arts/Culture CSR',
      entity_kind: 'organisation',
      description: 'Legacy target 2',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
  ]);

  const research: ResearchEntry[] = [
    makeProspect({
      recordId: 'p1',
      name: 'Maya Lin',
      entityKind: 'person',
      targetId: SPONSORS_TARGET_ID,
      targetType: SPONSORS_TARGET_LABEL,
      leadStatus: 'sent',
    }),
    makeProspect({
      recordId: 'o1',
      name: 'Penguin Press Ltd',
      entityKind: 'organisation',
      targetId: SPONSORS_TARGET_ID,
      targetType: SPONSORS_TARGET_LABEL,
      leadStatus: 'rejected',
    }),
  ];

  const summary = computeCampaignAnalytics({
    projectName: 'Maya Possible Entrants',
    brief: messyBrief,
    research,
  });

  assert.equal(summary.authorsVsSponsors.targetsSeparated, false);
  assert.equal(summary.authorsVsSponsors.needsDatabaseSync, true);
  assert.equal(summary.authorsVsSponsors.unsyncedProspectCount, 1);
  assert.equal(summary.authorsVsSponsors.authors.found, 1);
  assert.equal(summary.authorsVsSponsors.authors.emailsSent, 1);
  assert.equal(summary.authorsVsSponsors.sponsors.found, 1);
  assert.equal(summary.authorsVsSponsors.sponsors.rejected, 1);
  assert.equal(summary.authorsVsSponsors.publishingOrganisations.found, 0);
});

test('non-entrants campaigns (such as Press) use their own single or multi-target categories without forcing Authors/Sponsors split', () => {
  const pressBrief = makeMayaBrief([
    {
      id: 'target-press',
      target_type: 'Presses',
      entity_kind: 'organisation',
      description: 'Literary press, journalists, and book media outlets',
      geography_mode: 'unrestricted',
      geography: [],
      qualification_criteria: [],
      exclusion_criteria: [],
      priority: 'primary',
    },
  ]);
  pressBrief.project.name = 'Maya Press Outreach';
  pressBrief.project.description = 'Press outreach for the Maya Poetry Book Awards';

  const research: ResearchEntry[] = [
    makeProspect({
      recordId: 'press-1',
      name: 'The Guardian Books Desk',
      entityKind: 'organisation',
      targetId: 'legacy-import',
      targetType: 'Imported',
      leadStatus: 'sent',
      email: 'books@guardian.co.uk',
    }),
    makeProspect({
      recordId: 'press-2',
      name: 'Poetry London Editorial',
      entityKind: 'organisation',
      targetId: 'target-press',
      targetType: 'Presses',
      leadStatus: 'engaged',
      relationshipStatus: 'engaged',
    }),
  ];

  const summary = computeCampaignAnalytics({
    projectName: 'Maya Press Outreach',
    brief: pressBrief,
    research,
  });

  assert.equal(summary.authorsVsSponsors.isApplicable, false);
  assert.equal(summary.targetCategories.length, 1);
  assert.equal(summary.targetCategories[0]?.label, 'Presses');
  assert.equal(summary.targetCategories[0]?.found, 2);
  assert.equal(summary.targetCategories[0]?.emailsSent, 2);
  assert.equal(summary.targetCategories[0]?.engaged, 1);
  assert.equal(summary.targetCategoryAssignments.length, 2);

  // Research modal & Prospects filter target resolver must match Analytics count 1-to-1
  const resolvedCount = research.filter(
    (entry) => resolveProjectTargetForEntry(pressBrief.targets, entry)?.id === 'target-press',
  ).length;
  assert.equal(resolvedCount, summary.targetCategories[0]?.found);

  // Even if a Press campaign previously had Authors/Sponsors targets written to it,
  // isMayaOrEntrantsCampaign must never classify a Press project as an Entrants campaign.
  const accidentallySeparatedPress = buildAuthorsAndSponsorsBrief(pressBrief);
  assert.equal(
    isMayaOrEntrantsCampaign('Maya Press & Media', accidentallySeparatedPress),
    false,
  );
});
