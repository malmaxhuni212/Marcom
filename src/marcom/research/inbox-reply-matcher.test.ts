import assert from 'node:assert/strict';
import test from 'node:test';
import type { ResearchEntry } from '@/marcom/schemas/research-record';
import {
  matchInboxRepliesAcrossProjects,
  parseReplyQueries,
} from './inbox-reply-matcher';

function makeEntry(overrides: {
  id: string;
  name: string;
  organisation?: string | null;
  email?: string | null;
  website?: string | null;
  keyContactName?: string | null;
  leadStatus?: ResearchEntry['lead_status'];
  relationshipStatus?: ResearchEntry['relationship_status'];
}): ResearchEntry {
  return {
    seed: {
      name: overrides.name,
      entity_kind: 'organisation',
      organisation: overrides.organisation ?? undefined,
      website: overrides.website ?? undefined,
    },
    record: {
      research_record_version: '1.1',
      record_id: overrides.id,
      project_id: 'proj-1',
      brief_target_id: 't1',
      identity: {
        name: overrides.name,
        entity_kind: 'organisation',
        identity_verified: true,
      },
      target_type: 'Sponsors',
      role: null,
      organisation: overrides.organisation ?? null,
      country: 'UK',
      location: 'London',
      websites: overrides.website
        ? [{ url: overrides.website, type: 'company', title: null }]
        : [],
      social_profiles: [],
      public_contact: overrides.email
        ? [
            {
              kind: 'email',
              value: overrides.email,
              is_professional: true,
              source_ids: ['s1'],
              confidence: 'verified',
            },
          ]
        : [],
      key_contacts: overrides.keyContactName
        ? [
            {
              name: overrides.keyContactName,
              role: 'Partnerships',
              department: null,
              email: null,
              linkedin_url: null,
              phone: null,
              relevance: null,
              source_ids: ['s1'],
              confidence: 'verified',
            },
          ]
        : [],
      background: [],
      work_and_projects: [],
      achievements: [],
      industry_activity: [],
      qualification_assessment: [],
      reason_for_relevance: null,
      fit: { score: 80, band: 'strong', rationale: 'Good fit' },
      summary: 'Summary',
      evidence: [],
      sources: [],
      unknowns: [],
      contradictions: [],
      research_confidence: 'high',
      matched_prospect_id: null,
      researched_at: '2026-12-01T00:00:00.000Z',
      research_agent_version: '1.0',
    },
    qa: { status: 'passed', issues: [] },
    lead_status: overrides.leadStatus ?? 'sent',
    relationship_status: overrides.relationshipStatus ?? 'contacted',
    model: 'test-model',
    searches: [],
    search_provider: 'fake',
    search_request_ids: [],
    search_usage: { requests: 0, estimated_cost_usd: 0, latency_ms: 0 },
    search_warnings: [],
  };
}

test('parseReplyQueries strips bullet markers and deduplicates lines', () => {
  const parsed = parseReplyQueries(`
    1. Poetry Wales
    - Blurb (support@blurb.com)
    • Poetry Wales
  `);
  assert.deepEqual(parsed, ['Poetry Wales', 'Blurb (support@blurb.com)']);
});

test('matchInboxRepliesAcrossProjects matches emails, domains, reversed names, acronyms, and brand tokens without false positives', () => {
  const summary = matchInboxRepliesAcrossProjects(
    [
      'The Daydream Academy <jason@thedaydreamacademy.com>',
      'Ponting, Liz',
      'Penguin Random House UK',
      'Publishers Licensing Services (PLS)',
      'Alliance of Independent Authors (ALLi)',
      'Scrivener / Literature & Latte (sales@literatureandlatte.com)',
      'Arts Council England',
      'Support',
      'Unknown Sender XYZ',
    ],
    [
      {
        projectId: 'p-entrants',
        projectName: 'Maya Possible Entrants',
        entries: [
          makeEntry({
            id: 'r1',
            name: 'Daydream Academy',
            website: 'https://www.thedaydreamacademy.com',
          }),
          makeEntry({
            id: 'r2',
            name: 'Liz Ponting',
            leadStatus: 'sent',
          }),
          makeEntry({
            id: 'r3',
            name: 'Penguin Random House UK',
            leadStatus: 'engaged',
            relationshipStatus: 'engaged',
          }),
        ],
      },
      {
        projectId: 'p-sponsors',
        projectName: 'Maya Sponsors',
        entries: [
          makeEntry({
            id: 'r4',
            name: 'Publishers Licensing Services',
            leadStatus: 'sent',
          }),
          makeEntry({
            id: 'r5',
            name: 'ALLi',
            organisation: 'Alliance of Independent Authors',
            leadStatus: 'qualified',
            relationshipStatus: 'qualified',
          }),
          makeEntry({
            id: 'r6',
            name: 'Literature & Latte (Scrivener)',
            email: 'sales@literatureandlatte.com',
          }),
          makeEntry({
            id: 'r7',
            name: 'Arts Council England',
          }),
          makeEntry({
            id: 'r8',
            name: 'Arts Council of Wales',
          }),
          makeEntry({
            id: 'r9',
            name: 'Random Support Agency',
          }),
        ],
      },
    ],
  );

  const matchedIds = summary.matches.map((m) => m.recordId).sort();
  assert.deepEqual(matchedIds, ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
  assert.ok(!matchedIds.includes('r8'), 'Arts Council of Wales must not match Arts Council England');
  assert.ok(!matchedIds.includes('r9'), 'Generic "Support" must not match Random Support Agency');
  assert.deepEqual(summary.unmatchedQueries, ['Support', 'Unknown Sender XYZ']);

  const qualifiedMatch = summary.matches.find((m) => m.recordId === 'r5');
  assert.equal(qualifiedMatch?.isQualified, true);
  assert.equal(qualifiedMatch?.alreadyEngagedOrQualified, true);
});
