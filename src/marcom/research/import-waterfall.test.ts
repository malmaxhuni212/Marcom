import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoMapImportColumns,
  normalizeImportedLeadRows,
  parseLeadImportText,
} from './csv-import';
import { directFetchLeadWebsite, isDirectFetchSafeUrl } from './direct-fetch';
import {
  analyzeImportedLeadBatch,
  entryNeedsDeeperResearch,
  entryNeedsEmailLookup,
  runTargetedEmailLookup,
} from './import-waterfall';
import { ImportWaterfallJobPayloadSchema } from './job-contract';
import type { LLMProvider } from '@/marcom/llm/provider';
import type { SearchProvider } from '@/marcom/search/provider';
import type { StructuredBrief, Target } from '@/marcom/schemas/structured-brief';

const SAMPLE_TARGET: Target = {
  id: 'target-1',
  target_type: 'Independent Poetry Publishers',
  entity_kind: 'organisation',
  priority: 'primary',
  description: 'Independent presses publishing poetry collections in the UK',
  geography: ['United Kingdom'],
  qualification_criteria: [
    { text: 'Publishes independent poetry books', origin: 'explicit', needs_operational_definition: false },
  ],
  exclusion_criteria: [
    { text: 'Vanity presses', origin: 'explicit', needs_operational_definition: false },
  ],
};

const SAMPLE_BRIEF: StructuredBrief = {
  structured_brief_version: '1.0',
  project: {
    name: 'Maya Poetry Book Awards 2027',
    description: 'International poetry book competition for indie writers and small presses',
    primary_objective: 'Partner with independent poetry presses to promote entries',
    secondary_objectives: [],
    success_metrics: [],
  },
  targets: [SAMPLE_TARGET],
  personalization: {
    allowed: ['Recent poetry titles'],
    preferred_details: ['Catalogue focus'],
    tone: ['warm and professional'],
    avoid: ['generic flattery'],
  },
  outreach: {
    objectives: ['Invite small presses to submit poetry books'],
    channels: ['email'],
    tone: ['warm and professional'],
    approval_required: true,
  },
  database: {
    fields: [{ name: 'Name', purpose: 'Lead name', expected_source: 'research', required: true }],
  },
  research: {
    required_fields: [],
    preferred_source_types: [],
    evidence_requirements: [],
    verification_requirements: [],
    unknown_handling: 'leave_blank',
    search_settings: {
      default_result_limit: 50,
      keywords: ['independent poetry press'],
      excluded_keywords: [],
      excluded_domains: [],
      preferred_domains: [],
    },
  },
  human_review: {
    requirements: ['Verify fit'],
    approval_points: ['Approve before outreach'],
  },
  constraints: [],
  conflicts: [],
  approximations: [],
  unknowns_requiring_confirmation: [],
};

test('CSV & TSV import parser auto-maps columns, extracts buried emails/links, and deduplicates', () => {
  const csv = [
    'Name,Company,Website,Notes',
    'Alice Smith,Copper Press,copperpress.co.uk,"Poetry editor — contact alice@copperpress.co.uk or https://instagram.com/copperpress"',
    'Bob Jones,River Books,https://linkedin.com/in/bobjones,"No direct website yet"',
    'Alice Smith,Copper Press,https://copperpress.co.uk,"Duplicate row with same email alice@copperpress.co.uk"',
  ].join('\n');

  const table = parseLeadImportText(csv);
  assert.equal(table.hasHeaderRow, true);
  assert.equal(table.rows.length, 3);

  const mapping = autoMapImportColumns(table);
  assert.equal(mapping.name, 0);
  assert.equal(mapping.organisation, 1);
  assert.equal(mapping.website, 2);
  assert.equal(mapping.notes, 3);

  const leads = normalizeImportedLeadRows(table, mapping);
  assert.equal(leads.length, 2);
  assert.equal(leads[0]?.email, 'alice@copperpress.co.uk');
  assert.equal(leads[0]?.website, 'https://copperpress.co.uk/');
  assert.deepEqual(leads[0]?.social_urls, ['https://instagram.com/copperpress']);
  assert.equal(leads[1]?.website, undefined);
  assert.equal(leads[1]?.linkedin, 'https://linkedin.com/in/bobjones');
});

test('Stage 1 direct fetch blocks private/SSRF hosts and scrapes public emails + /contact subpage', async () => {
  assert.equal(isDirectFetchSafeUrl('http://127.0.0.1:8080/admin'), null);
  assert.equal(isDirectFetchSafeUrl('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(isDirectFetchSafeUrl('http://localhost:3000'), null);
  assert.notEqual(isDirectFetchSafeUrl('https://copperpress.org'), null);

  // LinkedIn is skipped as login-walled
  const walled = await directFetchLeadWebsite('https://www.linkedin.com/in/someone');
  assert.equal(walled.fetchedOk, false);
  assert.match(walled.skipReason ?? '', /social platform/i);

  // Public site with /contact follow-up for email
  const fetchedUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.endsWith('/contact')) {
      return new Response(
        '<html><head><title>Contact Copper Press</title></head><body><p>Email <a href="mailto:hello@copperpress.org">hello@copperpress.org</a></p></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }
    return new Response(
      '<html><head><title>Copper Press</title></head><body><p>Independent UK poetry publisher.</p><a href="/contact">Contact us</a><a href="https://instagram.com/copperpress">IG</a></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  };

  const result = await directFetchLeadWebsite('https://copperpress.org', {
    alreadyHasEmail: false,
    fetchImplementation: fakeFetch,
  });
  assert.equal(result.fetchedOk, true);
  assert.equal(fetchedUrls.length, 2);
  assert.deepEqual(result.emails, ['hello@copperpress.org']);
  assert.equal(result.socialUrls[0]?.platform, 'instagram');
});

test('Stages 2 & 3 preserve CSV emails, flag gaps accurately, and merge Stage 3 email lookup results', async () => {
  // Confirm payload schema defaults Stages 3 & 4 to false (unchecked by default)
  const defaultPayload = ImportWaterfallJobPayloadSchema.parse({
    schemaVersion: 1,
    mode: 'import_waterfall',
    batchId: 'batch-1',
    batchNumber: 1,
    searchPlanVersionId: '10000000-0000-4000-8000-000000000001',
    targetId: 'target-1',
    requestedCount: 200,
  });
  assert.equal(defaultPayload.autoFindEmails, false);
  assert.equal(defaultPayload.autoDeepResearch, false);
  assert.equal(defaultPayload.autoEmailMinFit, 7);
  assert.equal(defaultPayload.requestedCount, 200);

  const triageProvider: LLMProvider = {
    name: 'gemini',
    model: 'gemini-2.5-flash',
    async complete(req) {
      if (req.system.includes('Lead Triage Analyst')) {
        return JSON.stringify({
          results: [
            {
              index: 0,
              entity_kind: 'organisation',
              fit_rating: 9,
              fit_rationale: 'Strong UK indie poetry press match',
              summary: 'Copper Press publishes contemporary indie poetry collections and chapbooks in Bristol since 2018.',
              work_and_projects: ['Annual Poetry Pamphlet Series', 'Bristol Indie Poets Anthology'],
              needs_deeper_research: true, // Already detailed + fetchedOk -> must stay false (never waste Stage 4)
              deep_research_reason: null,
            },
            {
              index: 1,
              entity_kind: 'organisation',
              fit_rating: 7,
              fit_rationale: 'Relevant press but LinkedIn-only info is thin',
              summary: 'River Books is an independent press.',
              work_and_projects: [],
              needs_deeper_research: true,
              deep_research_reason: 'LinkedIn-only link — verify catalogue and email',
            },
          ],
        });
      }
      return JSON.stringify({
        emails: [{ email: 'editors@riverbooks.co.uk', source_id: 'E2' }],
        contact_forms: [],
        key_contacts: [],
      });
    },
  };

  const analyzed = await analyzeImportedLeadBatch({
    projectId: 'proj-1',
    brief: SAMPLE_BRIEF,
    target: SAMPLE_TARGET,
    leads: [
      {
        name: 'Copper Press',
        entity_kind: 'organisation',
        email: 'csv-contact@copperpress.org',
        website: 'https://copperpress.org',
        notes: 'Published 12 poetry titles',
      },
      {
        name: 'River Books',
        entity_kind: 'organisation',
        linkedin: 'https://linkedin.com/company/riverbooks',
      },
    ],
    triageProvider,
    batchId: 'batch-1',
    batchNumber: 1,
    fetchImplementation: (async () =>
      new Response(
        '<html><head><title>Copper Press</title></head><body><p>Bristol poetry press publishing indie poets since 2018.</p></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      )) as typeof fetch,
  });

  assert.equal(analyzed.length, 2);
  // Lead 0 preserves CSV-supplied email, uses 1-10 rating (9/10), and needs no email lookup or deeper research
  assert.equal(analyzed[0]?.fitRating10, 9);
  assert.equal(analyzed[0]?.hasEmail, true);
  assert.equal(analyzed[0]?.entry.record.public_contact[0]?.value, 'csv-contact@copperpress.org');
  assert.equal(entryNeedsEmailLookup(analyzed[0]!.entry), false);
  assert.equal(entryNeedsDeeperResearch(analyzed[0]!.entry), false);

  // Lead 1 has missing email + deeper research gap flagged
  assert.equal(analyzed[1]?.hasEmail, false);
  assert.equal(entryNeedsEmailLookup(analyzed[1]!.entry), true);
  assert.equal(entryNeedsDeeperResearch(analyzed[1]!.entry), true);

  // Stage 3 lightweight email lookup finds email and clears the missing_email unknown
  const fakeSearch: SearchProvider = {
    key: 'perplexity',
    capabilities: () => ({ maximumResults: 20, supportsDomainFilters: true, supportsCategory: false }),
    async search(req) {
      return {
        providerKey: 'perplexity',
        providerRequestId: 'pplx-email-1',
        query: req.query,
        candidates: [
          {
            providerResultId: 'p1',
            url: 'https://riverbooks.co.uk/contact',
            title: 'Contact River Books',
            author: null,
            publishedAt: null,
            text: 'Reach our poetry editors at editors@riverbooks.co.uk for submissions.',
            highlights: ['editors@riverbooks.co.uk'],
            score: 1,
          },
        ],
        latencyMs: 50,
        usage: { requests: 1, estimatedCostUsd: 0.005 },
        warnings: [],
      };
    },
  };

  const stage3 = await runTargetedEmailLookup({
    entry: analyzed[1]!.entry,
    target: SAMPLE_TARGET,
    searchProvider: fakeSearch,
    triageProvider,
  });
  assert.equal(stage3.foundEmail, true);
  assert.equal(stage3.addedContacts, 1);
  assert.equal(entryNeedsEmailLookup(stage3.entry), false);
  assert.equal(
    stage3.entry.record.public_contact.some((c) => c.value === 'editors@riverbooks.co.uk'),
    true,
  );
});
