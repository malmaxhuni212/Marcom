import { randomUUID } from 'node:crypto';
import type { LLMProvider } from '@/marcom/llm/provider';
import { extractJson } from '@/marcom/llm/provider';
import type { SearchProvider } from '@/marcom/search/provider';
import type { MemoryStore } from '@/marcom/memory/store';
import type { StructuredBrief, Target } from '@/marcom/schemas/structured-brief';
import type { PersonalizationSettings } from '@/marcom/schemas/personalization';
import {
  RESEARCH_RECORD_VERSION,
  type Evidence,
  type KeyContact,
  type ProspectSeed,
  type PublicContact,
  type ResearchEntry,
  type ResearchRecord,
  type SocialProfile,
  type Source,
  type Website,
} from '@/marcom/schemas/research-record';

type QualificationAssessment = ResearchRecord['qualification_assessment'][number];
type UnknownField = ResearchRecord['unknowns'][number];
import {
  buildTemplateResearchFocusBlock,
  isOrganisationProspect,
  runResearchAgent,
} from '@/marcom/agents/research/agent';
import { buildResearchAgentLearningPromptBlock } from '@/marcom/agents/research/search-learning';
import {
  fitScoreToRating10,
  rating10ToFitScore,
  type LeadRatingScore,
} from './rating-scale';
import type { ImportedLeadInput } from './csv-import';
import {
  detectSocialPlatform,
  directFetchLeadWebsite,
  extractPublicEmailsFromHtml,
  mapWithConcurrency,
  type DirectSiteFetchResult,
} from './direct-fetch';

export const IMPORT_SOURCE_URL = 'urn:marcom:import:csv';
export const IMPORT_STAGE2_BATCH_SIZE = 10;
export const IMPORT_STAGE1_CONCURRENCY = 6;

export interface AnalyzedImportedLead {
  entry: ResearchEntry;
  hasEmail: boolean;
  fitRating10: LeadRatingScore;
  fitScore: number;
  needsDeeperResearch: boolean;
  deepResearchReason: string | null;
}

interface BatchTriageItemOutput {
  index: number;
  entity_kind?: 'person' | 'organisation';
  role?: string | null;
  organisation?: string | null;
  country?: string | null;
  location?: string | null;
  fit_rating?: number;
  fit_score?: number;
  fit_rationale?: string;
  reason_for_relevance?: string | null;
  summary?: string;
  work_and_projects?: string[];
  achievements?: string[];
  background?: string[];
  needs_deeper_research?: boolean;
  deep_research_reason?: string | null;
}

function fitBandForScore(score: number): ResearchRecord['fit']['band'] {
  if (score >= 81) return 'highly_relevant';
  if (score >= 61) return 'strong';
  if (score >= 41) return 'possible';
  if (score >= 21) return 'weak';
  return 'irrelevant';
}

function cleanStringArray(value: unknown, max = 5): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((s) => s.length > 0)
    .slice(0, max);
}

function hasUsableEmail(record: ResearchRecord): boolean {
  if (record.public_contact.some((c) => c.kind === 'email' && c.value.includes('@'))) return true;
  if ((record.key_contacts ?? []).some((kc) => Boolean(kc.email && kc.email.includes('@')))) return true;
  return false;
}

/**
 * Helper used by UI & worker to check whether a ResearchEntry is missing an email.
 */
export function entryNeedsEmailLookup(entry: ResearchEntry): boolean {
  return !hasUsableEmail(entry.record);
}

/**
 * Helper used by UI & worker to check whether a ResearchEntry was flagged for deeper research.
 */
export function entryNeedsDeeperResearch(entry: ResearchEntry): boolean {
  return entry.record.unknowns.some((u) => u.field === 'additional_research');
}

function domainOfUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function inferEntityKind(lead: ImportedLeadInput, target: Target): 'person' | 'organisation' {
  if (lead.entity_kind === 'person' || lead.entity_kind === 'organisation') {
    return lead.entity_kind;
  }
  if (lead.role && lead.organisation) return 'person';
  return target.entity_kind === 'person' ? 'person' : 'organisation';
}

function buildEntryFromTriage(params: {
  projectId: string;
  target: Target;
  lead: ImportedLeadInput;
  site: DirectSiteFetchResult;
  triage: BatchTriageItemOutput | null;
  llmProvider: LLMProvider;
  batchId: string;
  batchNumber: number;
}): AnalyzedImportedLead {
  const { projectId, target, lead, site, triage, llmProvider, batchId, batchNumber } = params;
  const nowIso = new Date().toISOString();
  const recordId = `imp-${randomUUID().slice(0, 12)}`;
  const entityKind = triage?.entity_kind ?? inferEntityKind(lead, target);

  // Build Sources: CSV import source + any directly fetched pages
  const sources: Source[] = [
    {
      id: 'CSV',
      url: IMPORT_SOURCE_URL,
      title: 'Supplied via CSV import',
      source_type: 'user_import',
      retrieved_at: nowIso,
    },
  ];
  const pageSourceIds: string[] = [];
  site.pages.forEach((page, idx) => {
    const id = `S${idx + 1}`;
    pageSourceIds.push(id);
    sources.push({
      id,
      url: page.url,
      title: page.title || page.url,
      source_type: 'website',
      retrieved_at: page.retrievedAt,
    });
  });

  // Websites
  const websites: Website[] = [];
  const seenWebUrls = new Set<string>();
  const addWebsite = (url: string | undefined, title: string | null) => {
    if (!url) return;
    const key = url.trim().toLowerCase().replace(/\/+$/, '');
    if (!key || seenWebUrls.has(key)) return;
    seenWebUrls.add(key);
    websites.push({
      url: url.trim(),
      type: entityKind === 'organisation' ? 'company' : 'personal',
      title,
    });
  };
  if (lead.website) {
    addWebsite(lead.website, site.pages[0]?.title ?? null);
  }
  for (const page of site.pages) {
    addWebsite(page.url, page.title || null);
  }

  // Social Profiles (CSV-supplied + Stage 1 scraped)
  const socialProfiles: SocialProfile[] = [];
  const seenSocial = new Set<string>();
  const addSocial = (
    platform: SocialProfile['platform'],
    url: string,
    sourceId: string,
    verified: boolean,
  ) => {
    const key = `${platform}:${url.trim().toLowerCase().replace(/\/+$/, '')}`;
    if (seenSocial.has(key)) return;
    seenSocial.add(key);
    socialProfiles.push({
      platform,
      profile_url: url.trim(),
      username: null,
      display_name: null,
      verified_status: verified,
      confidence: verified ? 'verified' : 'likely',
      source_ids: [sourceId],
    });
  };
  if (lead.linkedin) {
    addSocial('linkedin', lead.linkedin, 'CSV', true);
  }
  for (const rawUrl of lead.social_urls ?? []) {
    const platform = detectSocialPlatform(rawUrl) ?? 'other';
    addSocial(platform, rawUrl, 'CSV', true);
  }
  for (const scraped of site.socialUrls) {
    addSocial(scraped.platform, scraped.url, pageSourceIds[0] ?? 'CSV', true);
  }

  // Public Contact Routes (CSV-supplied email preserved FIRST, then Stage 1 scraped emails)
  const publicContact: PublicContact[] = [];
  const seenEmails = new Set<string>();
  if (lead.email) {
    const norm = lead.email.trim().toLowerCase();
    seenEmails.add(norm);
    publicContact.push({
      kind: 'email',
      value: norm,
      is_professional: true,
      source_ids: ['CSV'],
      confidence: 'verified',
    });
  }
  for (const page of site.pages) {
    const srcIdx = site.pages.indexOf(page);
    const srcId = pageSourceIds[srcIdx] ?? 'S1';
    for (const foundEmail of page.emails) {
      const norm = foundEmail.trim().toLowerCase();
      if (seenEmails.has(norm)) continue;
      seenEmails.add(norm);
      publicContact.push({
        kind: 'email',
        value: norm,
        is_professional: true,
        source_ids: [srcId],
        confidence: 'verified',
      });
    }
  }

  const primaryEvidenceSources = pageSourceIds.length > 0 ? [pageSourceIds[0], 'CSV'] : ['CSV'];
  const rawFitInput = triage?.fit_rating ?? triage?.fit_score;
  const fitRating10 = fitScoreToRating10(rawFitInput, site.fetchedOk ? 6 : 5);
  const fitScore = rating10ToFitScore(fitRating10);
  const summary =
    triage?.summary?.trim() ||
    [lead.name, lead.role, lead.organisation, lead.notes?.slice(0, 220)].filter(Boolean).join(' — ');
  const workAndProjects = cleanStringArray(triage?.work_and_projects, 5);
  const achievements = cleanStringArray(triage?.achievements, 4);
  const background = cleanStringArray(triage?.background, 4);
  if (!background.length && lead.notes) {
    background.push(lead.notes.slice(0, 280));
  }

  const evidence: Evidence[] = [];
  if (summary) {
    evidence.push({
      claim: summary.slice(0, 300),
      field: 'summary',
      source_ids: primaryEvidenceSources,
      quote: site.pages[0]?.text.slice(0, 220) ?? lead.notes?.slice(0, 220) ?? null,
      confidence: site.fetchedOk ? 'verified' : 'likely',
    });
  }
  for (const item of workAndProjects.slice(0, 2)) {
    evidence.push({
      claim: item,
      field: 'work_and_projects',
      source_ids: primaryEvidenceSources,
      quote: null,
      confidence: site.fetchedOk ? 'verified' : 'likely',
    });
  }

  const hasEmail = seenEmails.size > 0;
  const thinContext = !site.fetchedOk && (!lead.notes || lead.notes.length < 80);
  // Skip Stage 4 for leads that are already well-detailed & verified, or clearly low fit (1–4).
  const isAlreadyDetailed =
    site.fetchedOk && workAndProjects.length >= 2 && summary.length >= 80;
  const needsDeeperResearch =
    !isAlreadyDetailed &&
    fitRating10 >= 5 &&
    (Boolean(triage?.needs_deeper_research) || thinContext);
  const deepResearchReason = needsDeeperResearch
    ? triage?.deep_research_reason?.trim() ||
      (thinContext
        ? site.skipReason ||
          'Promising lead with limited info — needs brief verification to stamp its quality.'
        : 'High-potential match — needs a bit more verified detail to confirm quality.')
    : null;

  const unknowns: UnknownField[] = [];
  if (!hasEmail) {
    unknowns.push({
      field: 'email',
      reason: 'No email supplied in import or found on website — eligible for Stage 3 email lookup.',
    });
  }
  if (needsDeeperResearch && deepResearchReason) {
    unknowns.push({
      field: 'additional_research',
      reason: deepResearchReason,
    });
  }

  const qualificationAssessment: QualificationAssessment[] = (target.qualification_criteria ?? [])
    .slice(0, 6)
    .map((criterion) => ({
      criterion: criterion.text,
      status: fitScore >= 70 ? 'met' : fitScore >= 45 ? 'partially_met' : 'unknown',
      note: triage?.fit_rationale?.slice(0, 200) ?? null,
      source_ids: primaryEvidenceSources,
    }));

  const record: ResearchRecord = {
    research_record_version: RESEARCH_RECORD_VERSION,
    record_id: recordId,
    project_id: projectId,
    brief_target_id: target.id,
    identity: {
      name: lead.name,
      entity_kind: entityKind,
      identity_verified: site.fetchedOk || Boolean(lead.website || lead.linkedin || lead.email),
    },
    target_type: target.target_type,
    role: triage?.role?.trim() || lead.role || null,
    organisation: triage?.organisation?.trim() || lead.organisation || null,
    country: triage?.country?.trim() || lead.country || null,
    location: triage?.location?.trim() || lead.location || null,
    websites,
    social_profiles: socialProfiles,
    public_contact: publicContact,
    key_contacts: [],
    background,
    work_and_projects: workAndProjects,
    achievements,
    industry_activity: [],
    qualification_assessment: qualificationAssessment,
    reason_for_relevance: triage?.reason_for_relevance?.trim() || triage?.fit_rationale?.trim() || null,
    fit: {
      score: fitScore,
      band: fitBandForScore(fitScore),
      rationale:
        triage?.fit_rationale?.trim() ||
        'Scored from imported CSV fields and direct website verification.',
    },
    summary,
    evidence,
    sources,
    unknowns,
    contradictions: [],
    research_confidence: site.fetchedOk ? 'high' : lead.notes && lead.notes.length >= 80 ? 'medium' : 'low',
    matched_prospect_id: null,
    researched_at: nowIso,
    research_agent_version: 'import-waterfall-1.0',
  };

  const seed: ProspectSeed = {
    name: lead.name,
    entity_kind: lead.entity_kind,
    organisation: lead.organisation,
    role: lead.role,
    website: lead.website,
    linkedin: lead.linkedin,
    country: lead.country,
    notes: lead.notes,
  };

  const entry: ResearchEntry = {
    record,
    seed,
    qa: {
      status: 'passed',
      issues: [],
    },
    relationship_status: null,
    model: llmProvider.model ?? llmProvider.name,
    ai_provider: llmProvider.name,
    searches: site.pages.map((p) => `direct_fetch:${p.url}`),
    search_provider: 'csv_import',
    search_request_ids: [],
    search_usage: {
      requests: 0,
      estimated_cost_usd: 0,
      latency_ms: 0,
    },
    search_warnings: site.skipReason && !site.fetchedOk ? [site.skipReason] : [],
    batch_id: batchId,
    batch_number: batchNumber,
  };

  return {
    entry,
    hasEmail,
    fitRating10,
    fitScore,
    needsDeeperResearch,
    deepResearchReason,
  };
}

/**
 * Stages 1 & 2 of the 4-Stage Waterfall:
 * - Stage 1 ($0): Parallel direct HTTP fetch of supplied website URLs (homepage + /contact or /about).
 * - Stage 2 (Low cost): Batched LLM fit scoring, template hook extraction, and gap flagging (10 leads/call).
 */
export async function analyzeImportedLeadBatch(input: {
  projectId: string;
  brief: StructuredBrief;
  target: Target;
  leads: ImportedLeadInput[];
  triageProvider: LLMProvider;
  existingEntries?: ResearchEntry[];
  personalizationSettings?: Partial<PersonalizationSettings> | null;
  batchId: string;
  batchNumber: number;
  fetchImplementation?: typeof fetch;
  onStageProgress?: (message: string) => void;
}): Promise<AnalyzedImportedLead[]> {
  const {
    projectId,
    brief,
    target,
    leads,
    triageProvider,
    existingEntries,
    personalizationSettings,
    batchId,
    batchNumber,
    fetchImplementation,
    onStageProgress,
  } = input;

  if (!leads.length) return [];

  // Stage 1 ($0): Direct website fetch in parallel
  onStageProgress?.(`Stage 1: Fetching supplied website links for ${leads.length} lead(s)…`);
  const fetchedSites = await mapWithConcurrency(
    leads,
    IMPORT_STAGE1_CONCURRENCY,
    async (lead) =>
      directFetchLeadWebsite(lead.website, {
        alreadyHasEmail: Boolean(lead.email),
        fetchImplementation,
      }),
  );

  // Stage 2: Batched fit scoring & gap flagging (10 leads per LLM call)
  const learningBlock = buildResearchAgentLearningPromptBlock(existingEntries, target.target_type);
  const templateBlock = buildTemplateResearchFocusBlock(brief, target, personalizationSettings);

  const qualificationLines = (target.qualification_criteria ?? [])
    .map((c) => `- ${c.text}`)
    .join('\n');
  const exclusionLines = (target.exclusion_criteria ?? [])
    .map((c) => `- ${typeof c === 'string' ? c : c.text}`)
    .join('\n');

  const systemPrompt = [
    'You are MARCOM Lead Triage Analyst. Evaluate a batch of imported leads strictly from their CSV fields and directly fetched website snippets.',
    'Never invent facts, emails, or URLs not present in the provided input.',
    'Rate each lead fit_rating as an integer from 1 to 10 matching MARCOM\'s 1–10 lead rating scale (1 = Hard Exclude, 2 = Strong Exclude, 3 = Soft Exclude, 4 = Below Threshold, 5 = Borderline, 6 = Baseline Good, 7 = Strong Fit, 8 = High-Priority Target, 9 = Top-Tier Target, 10 = Ideal Benchmark). Base fit_rating strictly on alignment with the project objective, target criteria, exclusions, and any 1–10 human rating calibration. Do NOT lower fit_rating solely because an email address is missing.',
    'Flag needs_deeper_research=true ONLY for promising / high-potential leads (or leads closely resembling top-rated 8–10 leads) that just need a bit more verified info to stamp their quality (e.g. thin CSV notes, LinkedIn-only link, or missing concrete work/projects). Set needs_deeper_research=false if the lead is ALREADY detailed and clearly verified from its website/CSV, OR if it is clearly Low fit (1–4).',
    'Return ONLY a JSON object: {"results":[{"index":0,"entity_kind":"person|organisation","role":null,"organisation":null,"country":null,"location":null,"fit_rating":8,"fit_rationale":"...","reason_for_relevance":"...","summary":"...","work_and_projects":["..."],"achievements":["..."],"background":["..."],"needs_deeper_research":false,"deep_research_reason":null}]}',
  ].join('\n');

  const results: AnalyzedImportedLead[] = [];

  for (let start = 0; start < leads.length; start += IMPORT_STAGE2_BATCH_SIZE) {
    const chunkLeads = leads.slice(start, start + IMPORT_STAGE2_BATCH_SIZE);
    const chunkSites = fetchedSites.slice(start, start + IMPORT_STAGE2_BATCH_SIZE);
    onStageProgress?.(
      `Stage 2: Analyzing fit for leads ${start + 1}–${start + chunkLeads.length} of ${leads.length}…`,
    );

    const payloadLeads = chunkLeads.map((lead, idx) => ({
      index: idx,
      name: lead.name,
      entity_kind: lead.entity_kind,
      organisation: lead.organisation ?? null,
      role: lead.role ?? null,
      email_supplied: Boolean(lead.email),
      website: lead.website ?? null,
      linkedin: lead.linkedin ?? null,
      country: lead.country ?? null,
      location: lead.location ?? null,
      notes: lead.notes?.slice(0, 900) ?? null,
      website_fetch_ok: chunkSites[idx]!.fetchedOk,
      website_fetch_note: chunkSites[idx]!.skipReason ?? null,
      website_emails_found: chunkSites[idx]!.emails.length,
      website_text: chunkSites[idx]!.combinedText.slice(0, 1_400) || null,
    }));

    const userPrompt = JSON.stringify({
      project: {
        name: brief.project.name,
        objective: (brief.project.primary_objective || brief.project.description).slice(0, 400),
      },
      target: {
        target_type: target.target_type,
        entity_kind: target.entity_kind,
        description: target.description?.slice(0, 300) ?? null,
        geography: target.geography,
        qualification_criteria: qualificationLines || '(none)',
        exclusions: exclusionLines || '(none)',
      },
      human_rating_calibration: learningBlock ?? null,
      outreach_template_details_to_look_for: templateBlock ?? null,
      leads: payloadLeads,
    });

    const triageByIndex = new Map<number, BatchTriageItemOutput>();
    try {
      const raw = await triageProvider.complete({
        system: systemPrompt,
        user: userPrompt,
        maxTokens: 3_500,
      });
      const parsed = extractJson(raw) as { results?: unknown };
      if (Array.isArray(parsed?.results)) {
        for (const item of parsed.results) {
          if (item && typeof item === 'object' && typeof (item as { index?: unknown }).index === 'number') {
            triageByIndex.set((item as BatchTriageItemOutput).index, item as BatchTriageItemOutput);
          }
        }
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'import.stage2_batch_triage_fallback',
          batchSize: chunkLeads.length,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }

    for (let idx = 0; idx < chunkLeads.length; idx++) {
      const analyzed = buildEntryFromTriage({
        projectId,
        target,
        lead: chunkLeads[idx]!,
        site: chunkSites[idx]!,
        triage: triageByIndex.get(idx) ?? null,
        llmProvider: triageProvider,
        batchId,
        batchNumber,
      });
      results.push(analyzed);
    }
  }

  return results;
}

/**
 * Stage 3: Lightweight targeted email & key-contact lookup for ONE lead missing an email.
 * Uses only 1 focused search call + 1 cheap extraction pass (verbatim-verified against results).
 */
export async function runTargetedEmailLookup(input: {
  entry: ResearchEntry;
  target: Target;
  searchProvider: SearchProvider;
  triageProvider: LLMProvider;
}): Promise<{ entry: ResearchEntry; foundEmail: boolean; addedContacts: number }> {
  const { entry, target, searchProvider, triageProvider } = input;
  const record = entry.record;
  const name = record.identity.name ?? entry.seed.name;
  const org = record.organisation ?? entry.seed.organisation ?? '';
  const primaryWebsite = record.websites[0]?.url ?? entry.seed.website;
  const domain = domainOfUrl(primaryWebsite);
  const isOrg = isOrganisationProspect(entry.seed, target);

  const query = isOrg
    ? [name, 'contact email partnerships press editorial team', domain ? `site:${domain}` : '']
        .filter(Boolean)
        .join(' ')
        .slice(0, 350)
    : [name, org, 'email contact'].filter(Boolean).join(' ').slice(0, 350);

  const caps = searchProvider.capabilities();
  const searchResponse = await searchProvider.search({
    query,
    resultLimit: Math.min(8, caps.maximumResults),
    includeDomains: [],
    excludeDomains: [],
  });

  if (!searchResponse.candidates.length) {
    return { entry, foundEmail: false, addedContacts: 0 };
  }

  const nowIso = new Date().toISOString();
  const existingSources = [...record.sources];
  const newSources: Source[] = [];
  let nextSourceNum = existingSources.length + 1;
  const evidenceBlocks: string[] = [];
  const rawCombinedText: string[] = [];

  for (const candidate of searchResponse.candidates.slice(0, 6)) {
    const srcId = `E${nextSourceNum++}`;
    const snippet = [candidate.highlights.join('\n'), candidate.text]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1_400);
    newSources.push({
      id: srcId,
      url: candidate.url,
      title: candidate.title || candidate.url,
      source_type: 'search_result',
      retrieved_at: nowIso,
    });
    evidenceBlocks.push(`SOURCE ID: ${srcId}\nURL: ${candidate.url}\nTITLE: ${candidate.title}\nCONTENT: ${snippet}`);
    rawCombinedText.push(`${candidate.url}\n${candidate.title}\n${snippet}`);
  }

  const combinedText = rawCombinedText.join('\n\n');
  const combinedLower = combinedText.toLowerCase();

  // Deterministic regex extraction of verbatim emails from search snippets
  const deterministicEmails = extractPublicEmailsFromHtml(combinedText, combinedText);

  // Cheap LLM pass to link emails to contact forms & named decision-makers (strictly verbatim)
  const extractedEmails: Array<{ email: string; source_id: string }> = [];
  const extractedKeyContacts: KeyContact[] = [];
  const extractedContactForms: Array<{ url: string; source_id: string }> = [];

  try {
    const raw = await triageProvider.complete({
      system:
        'Extract ONLY verbatim public contact details (emails, contact form URLs, and named staff contacts at the target organisation) from the supplied search results. Never guess or construct an email address. Return JSON only: {"emails":[{"email":"...","source_id":"E1"}],"contact_forms":[{"url":"...","source_id":"E1"}],"key_contacts":[{"name":"...","role":"...","email":null,"linkedin_url":null,"relevance":"...","source_id":"E1"}]}',
      user: `TARGET LEAD: ${name}${org ? ` (${org})` : ''}\nWEBSITE: ${primaryWebsite ?? 'unknown'}\n\nSUPPLIED SEARCH RESULTS:\n${evidenceBlocks.join('\n\n')}`,
      maxTokens: 900,
    });
    const parsed = extractJson(raw) as {
      emails?: Array<{ email?: unknown; source_id?: unknown }>;
      contact_forms?: Array<{ url?: unknown; source_id?: unknown }>;
      key_contacts?: Array<{
        name?: unknown;
        role?: unknown;
        email?: unknown;
        linkedin_url?: unknown;
        relevance?: unknown;
        source_id?: unknown;
      }>;
    };

    const validSourceIds = new Set(newSources.map((s) => s.id));
    const fallbackSrc = newSources[0]?.id ?? 'E1';

    if (Array.isArray(parsed?.emails)) {
      for (const item of parsed.emails) {
        const email = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
        if (!email || !email.includes('@') || !combinedLower.includes(email)) continue;
        const src =
          typeof item.source_id === 'string' && validSourceIds.has(item.source_id)
            ? item.source_id
            : fallbackSrc;
        extractedEmails.push({ email, source_id: src });
      }
    }

    if (Array.isArray(parsed?.contact_forms)) {
      for (const item of parsed.contact_forms) {
        const url = typeof item?.url === 'string' ? item.url.trim() : '';
        if (!url || !/^https?:\/\//i.test(url) || !combinedLower.includes(url.toLowerCase())) continue;
        const src =
          typeof item.source_id === 'string' && validSourceIds.has(item.source_id)
            ? item.source_id
            : fallbackSrc;
        extractedContactForms.push({ url, source_id: src });
      }
    }

    if (Array.isArray(parsed?.key_contacts)) {
      for (const kc of parsed.key_contacts) {
        const kcName = typeof kc?.name === 'string' ? kc.name.trim() : '';
        if (!kcName || !combinedLower.includes(kcName.toLowerCase())) continue;
        const kcEmail =
          typeof kc.email === 'string' && kc.email.includes('@') && combinedLower.includes(kc.email.trim().toLowerCase())
            ? kc.email.trim().toLowerCase()
            : null;
        const kcLinkedIn =
          typeof kc.linkedin_url === 'string' &&
          /linkedin\.com\//i.test(kc.linkedin_url) &&
          combinedLower.includes(kc.linkedin_url.trim().toLowerCase())
            ? kc.linkedin_url.trim()
            : null;
        if (!kcEmail && !kcLinkedIn) continue;
        const src =
          typeof kc.source_id === 'string' && validSourceIds.has(kc.source_id)
            ? kc.source_id
            : fallbackSrc;
        extractedKeyContacts.push({
          name: kcName,
          role: typeof kc.role === 'string' && kc.role.trim() ? kc.role.trim() : null,
          department: null,
          email: kcEmail,
          linkedin_url: kcLinkedIn,
          phone: null,
          relevance: typeof kc.relevance === 'string' && kc.relevance.trim() ? kc.relevance.trim() : null,
          source_ids: [src],
          confidence: 'verified',
        });
      }
    }
  } catch {
    // Fall back gracefully to deterministic email matches
  }

  // Merge deterministic emails that LLM missed
  for (const email of deterministicEmails) {
    if (!extractedEmails.some((e) => e.email === email)) {
      const matchingSource =
        newSources.find((_, idx) => (rawCombinedText[idx] ?? '').toLowerCase().includes(email))?.id ??
        newSources[0]!.id;
      extractedEmails.push({ email, source_id: matchingSource });
    }
  }

  const existingContactValues = new Set(
    record.public_contact.map((c) => `${c.kind}:${c.value.trim().toLowerCase()}`),
  );
  const updatedContacts = [...record.public_contact];
  let addedContacts = 0;

  for (const item of extractedEmails) {
    const key = `email:${item.email}`;
    if (existingContactValues.has(key)) continue;
    existingContactValues.add(key);
    updatedContacts.push({
      kind: 'email',
      value: item.email,
      is_professional: true,
      source_ids: [item.source_id],
      confidence: 'verified',
    });
    addedContacts += 1;
  }

  for (const form of extractedContactForms) {
    const key = `contact_form:${form.url.toLowerCase()}`;
    if (existingContactValues.has(key)) continue;
    existingContactValues.add(key);
    updatedContacts.push({
      kind: 'contact_form',
      value: form.url,
      is_professional: true,
      source_ids: [form.source_id],
      confidence: 'verified',
    });
    addedContacts += 1;
  }

  const existingKeyContacts = [...(record.key_contacts ?? [])];
  const existingKcNames = new Set(existingKeyContacts.map((k) => k.name.toLowerCase()));
  for (const kc of extractedKeyContacts) {
    if (existingKcNames.has(kc.name.toLowerCase())) continue;
    existingKcNames.add(kc.name.toLowerCase());
    existingKeyContacts.push(kc);
    addedContacts += 1;
  }

  const foundEmail =
    updatedContacts.some((c) => c.kind === 'email') ||
    existingKeyContacts.some((k) => Boolean(k.email));

  const updatedUnknowns = foundEmail
    ? record.unknowns.filter((u) => u.field !== 'email')
    : record.unknowns;

  const usedSourceIds = new Set<string>([
    ...updatedContacts.flatMap((c) => c.source_ids),
    ...existingKeyContacts.flatMap((k) => k.source_ids),
  ]);
  const keptNewSources = newSources.filter((s) => usedSourceIds.has(s.id));

  const updatedEntry: ResearchEntry = {
    ...entry,
    record: {
      ...record,
      public_contact: updatedContacts,
      key_contacts: existingKeyContacts,
      sources: [...existingSources, ...keptNewSources],
      unknowns: updatedUnknowns,
      researched_at: nowIso,
    },
    searches: [...entry.searches, query],
    search_provider: searchResponse.providerKey,
    search_request_ids: [
      ...entry.search_request_ids,
      ...(searchResponse.providerRequestId ? [searchResponse.providerRequestId] : []),
    ],
    search_usage: {
      requests: entry.search_usage.requests + searchResponse.usage.requests,
      estimated_cost_usd:
        entry.search_usage.estimated_cost_usd + (searchResponse.usage.estimatedCostUsd ?? 0),
      latency_ms: entry.search_usage.latency_ms + searchResponse.latencyMs,
    },
  };

  return { entry: updatedEntry, foundEmail, addedContacts };
}

/**
 * Stage 4: Selective deep research enrichment for an existing lead.
 * Runs the full Research Agent (Perplexity paid models for paid accounts) and merges
 * any CSV-supplied contacts, websites, socials, and human review metadata so nothing is lost.
 */
export async function runSelectiveDeepResearch(input: {
  projectId: string;
  brief: StructuredBrief;
  entry: ResearchEntry;
  store: MemoryStore;
  searchProvider: SearchProvider;
  llmProvider: LLMProvider;
  existingEntries: ResearchEntry[];
  personalizationSettings?: Partial<PersonalizationSettings> | null;
  onProgress?: (message: string) => void;
}): Promise<ResearchEntry> {
  const {
    projectId,
    brief,
    entry,
    store,
    searchProvider,
    llmProvider,
    existingEntries,
    personalizationSettings,
    onProgress,
  } = input;

  const seed: ProspectSeed = {
    ...entry.seed,
    name: entry.record.identity.name ?? entry.seed.name,
    entity_kind: entry.record.identity.entity_kind,
    organisation: entry.record.organisation ?? entry.seed.organisation,
    role: entry.record.role ?? entry.seed.role,
    website: entry.record.websites[0]?.url ?? entry.seed.website,
    linkedin:
      entry.record.social_profiles.find((s) => s.platform === 'linkedin')?.profile_url ??
      entry.seed.linkedin,
    country: entry.record.country ?? entry.seed.country,
  };

  const fresh = await runResearchAgent({
    projectId,
    brief,
    targetId: entry.record.brief_target_id,
    seed,
    store,
    searchProvider,
    llmProvider,
    existingEntries,
    personalizationSettings,
    onProgress: onProgress ? ({ message }) => onProgress(message) : undefined,
  });

  // Preserve CSV-supplied contacts/socials/websites so user-provided data is never lost
  const hasCsvSource = entry.record.sources.some((s) => s.id === 'CSV' || s.url === IMPORT_SOURCE_URL);
  const mergedSources = [...fresh.record.sources];
  if (hasCsvSource && !mergedSources.some((s) => s.id === 'CSV')) {
    const csvSource = entry.record.sources.find((s) => s.id === 'CSV' || s.url === IMPORT_SOURCE_URL);
    if (csvSource) mergedSources.push({ ...csvSource, id: 'CSV' });
  }

  const mergedContacts = [...fresh.record.public_contact];
  const seenContact = new Set(
    mergedContacts.map((c) => `${c.kind}:${c.value.trim().toLowerCase()}`),
  );
  for (const prev of entry.record.public_contact) {
    const key = `${prev.kind}:${prev.value.trim().toLowerCase()}`;
    if (!seenContact.has(key)) {
      seenContact.add(key);
      mergedContacts.push({
        ...prev,
        source_ids: hasCsvSource && prev.source_ids.includes('CSV') ? ['CSV'] : prev.source_ids,
      });
    }
  }

  const mergedWebsites = [...fresh.record.websites];
  const seenWeb = new Set(mergedWebsites.map((w) => w.url.trim().toLowerCase().replace(/\/+$/, '')));
  for (const prev of entry.record.websites) {
    const key = prev.url.trim().toLowerCase().replace(/\/+$/, '');
    if (!seenWeb.has(key)) {
      seenWeb.add(key);
      mergedWebsites.push(prev);
    }
  }

  const mergedSocials = [...fresh.record.social_profiles];
  const seenSoc = new Set(
    mergedSocials.map((s) => `${s.platform}:${s.profile_url.trim().toLowerCase().replace(/\/+$/, '')}`),
  );
  for (const prev of entry.record.social_profiles) {
    const key = `${prev.platform}:${prev.profile_url.trim().toLowerCase().replace(/\/+$/, '')}`;
    if (!seenSoc.has(key)) {
      seenSoc.add(key);
      mergedSocials.push({
        ...prev,
        source_ids: hasCsvSource && prev.source_ids.includes('CSV') ? ['CSV'] : prev.source_ids,
      });
    }
  }

  const mergedUnknowns = fresh.record.unknowns.filter(
    (u) =>
      u.field !== 'additional_research' &&
      !(u.field === 'email' && mergedContacts.some((c) => c.kind === 'email')),
  );

  const nextLeadStatus =
    entry.lead_status === 'more_research' ? ('to_review' as const) : entry.lead_status;
  const nextReview =
    entry.review?.status === 'enrichment_requested'
      ? { ...entry.review, status: 'needs_review' as const }
      : entry.review;

  return {
    ...fresh,
    record: {
      ...fresh.record,
      record_id: entry.record.record_id,
      websites: mergedWebsites,
      social_profiles: mergedSocials,
      public_contact: mergedContacts,
      sources: mergedSources,
      unknowns: mergedUnknowns,
    },
    review: nextReview,
    lead_status: nextLeadStatus,
    lead_rating: entry.lead_rating,
    batch_id: entry.batch_id,
    batch_number: entry.batch_number,
  };
}
