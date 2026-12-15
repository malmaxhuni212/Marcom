/**
 * Author vs. Sponsor Prospect Classifier & Campaign Analytics Aggregator.
 *
 * Reviews every prospect in a campaign (especially Maya Possible Entrants) using
 * multi-signal deterministic analysis plus optional batched AI refinement for ambiguous
 * records, cleanly separating Authors (entrants/poets/writers) from Sponsors
 * (corporate brands, foundations, trusts, publishing services, literary orgs & partners),
 * and computing exact Found & Emails Sent counts per category for /analytics.
 */

import type { LLMProvider } from '@/marcom/llm/provider';
import { extractJson } from '@/marcom/llm/provider';
import type { PersonalizationEntry, PersonalizationSettings } from '@/marcom/schemas/personalization';
import { normalizeCategoryKey } from '@/marcom/schemas/personalization';
import type { ResearchEntry } from '@/marcom/schemas/research-record';
import type { StructuredBrief, Target } from '@/marcom/schemas/structured-brief';
import { resolveLeadStatus, type LeadStatus } from './status';

export type MayaCategoryKey = 'authors' | 'sponsors' | 'publishing_organisations';

export const AUTHORS_TARGET_ID = 'target-authors';
export const SPONSORS_TARGET_ID = 'target-sponsors';
export const PUBLISHING_ORGS_TARGET_ID = 'target-publishing-organisations';
export const AUTHORS_TARGET_LABEL = 'Authors';
export const SPONSORS_TARGET_LABEL = 'Sponsors';
export const PUBLISHING_ORGS_TARGET_LABEL = 'Publishing Organisations';

export function targetMetaForCategory(category: MayaCategoryKey): {
  targetId:
    | typeof AUTHORS_TARGET_ID
    | typeof SPONSORS_TARGET_ID
    | typeof PUBLISHING_ORGS_TARGET_ID;
  targetType:
    | typeof AUTHORS_TARGET_LABEL
    | typeof SPONSORS_TARGET_LABEL
    | typeof PUBLISHING_ORGS_TARGET_LABEL;
} {
  if (category === 'authors') {
    return { targetId: AUTHORS_TARGET_ID, targetType: AUTHORS_TARGET_LABEL };
  }
  if (category === 'publishing_organisations') {
    return { targetId: PUBLISHING_ORGS_TARGET_ID, targetType: PUBLISHING_ORGS_TARGET_LABEL };
  }
  return { targetId: SPONSORS_TARGET_ID, targetType: SPONSORS_TARGET_LABEL };
}

export interface ProspectCategoryClassification {
  recordId: string;
  name: string;
  entityKind: 'person' | 'organisation' | 'unknown';
  category: MayaCategoryKey;
  targetId:
    | typeof AUTHORS_TARGET_ID
    | typeof SPONSORS_TARGET_ID
    | typeof PUBLISHING_ORGS_TARGET_ID;
  targetType:
    | typeof AUTHORS_TARGET_LABEL
    | typeof SPONSORS_TARGET_LABEL
    | typeof PUBLISHING_ORGS_TARGET_LABEL;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  signals: string[];
  currentTargetId: string;
  currentTargetType: string;
  needsUpdate: boolean;
  classifiedBy: 'deterministic' | 'ai' | 'manual';
}

export interface CategoryMetrics {
  id: string;
  label: string;
  description: string;
  entityKind: 'person' | 'organisation' | 'mixed';
  found: number;
  emailsSent: number;
  sentOnly: number;
  engaged: number;
  qualified: number;
  personalized: number;
  toReview: number;
  moreResearch: number;
  rejected: number;
  verified: number;
  withEmail: number;
  sendRatePct: number;
}

export interface ProjectLeadCategoryAssignment {
  recordId: string;
  name: string;
  entityKind: 'person' | 'organisation' | 'unknown';
  categoryId: string;
  categoryLabel: string;
  role: string | null;
  organisation: string | null;
}

export interface CampaignAnalyticsSummary {
  totalFound: number;
  totalEmailsSent: number;
  totalSentOnly: number;
  totalEngaged: number;
  totalQualified: number;
  totalPersonalized: number;
  totalToReview: number;
  totalMoreResearch: number;
  totalRejected: number;
  totalVerified: number;
  totalWithEmail: number;
  totalDraftsReady: number;
  sendRatePct: number;
  responseRatePct: number;
  targetCategories: CategoryMetrics[];
  targetCategoryAssignments: ProjectLeadCategoryAssignment[];
  authorsVsSponsors: {
    isApplicable: boolean;
    targetsSeparated: boolean;
    needsDatabaseSync: boolean;
    unsyncedProspectCount: number;
    authors: CategoryMetrics;
    sponsors: CategoryMetrics;
    publishingOrganisations: CategoryMetrics;
    classifications: ProspectCategoryClassification[];
  };
}

const SENT_STATUSES = new Set<LeadStatus>(['sent', 'engaged', 'qualified']);

const AUTHOR_TARGET_PATTERN =
  /\b(author|authors|poet|poets|writer|writers|novelist|novelists|indie writer|self[- ]published)\b/i;

const SPONSOR_TARGET_PATTERN =
  /\b(sponsor|sponsors|sponsorship|corporate|brand|brands|csr|philanthrop|trust|trusts|foundation|foundations|grant|funding|investor|partner|partners|partnership|publisher|publishers|press|presses|publishing technology|author services|bookseller|media|outlet|magazine|literary organi[sz]ation|writing communit|universit|education|institution|association|charity|nonprofit|non-profit)\b/i;

const AUTHOR_ROLE_PATTERN =
  /\b(poet|author|writer|novelist|essayist|playwright|memoirist|lyricist|storyteller|spoken[- ]word|creative writer|indie author|debut author|self[- ]published|fiction writer|non[- ]fiction writer|children'?s author|screenwriter)\b/i;

const SPONSOR_ROLE_PATTERN =
  /\b(sponsorship|sponsor|partnerships?|csr|corporate social responsibility|philanthrop|grant[- ]?mak|grants? officer|programme? officer|program director|foundation director|trustee|brand director|brand manager|head of brand|marketing director|head of marketing|vp marketing|chief marketing|communications director|head of communications|business development|commercial director|commissioning editor|managing director|publishing house|literary agency|press director|fundraising|donor|corporate partnerships|head of arts)\b/i;

const ORG_NAME_PATTERN =
  /\b(press|publishing|publishers?|books?|ltd|limited|llc|inc|plc|group|media|foundation|trust|charity|council|society|association|guild|network|collective|institute|university|college|academy|festival|awards?|magazine|journal|review|bookshop|bookstore|agency|studio|partners?|communications?|services?|technologies|tech|solutions|fund|pen|hub|centre|center|club|alliance|federation|board|house|imprint|corporation|corp|holdings|bank|retail|brands?)\b/i;

const AUTHOR_TEXT_PATTERN =
  /\b(published (?:a |several |multiple |over )?(?:book|books|novel|novels|poetry|poems|chapbook|collection|anthology|memoir|debut)|poetry collection|chapbook|debut collection|self[- ]published|indie author|indie poet|poet laureate|bestselling author|award[- ]winning poet|award[- ]winning author|writes? poetry|writes? fiction|creative writing|short stor(?:y|ies)|goodreads\.com\/author)\b/i;

const SPONSOR_TEXT_PATTERN =
  /\b(sponsor(?:s|ship|ing)?|corporate social responsibility|\bcsr\b|grant[- ]?making|philanthropic|charitable trust|arts funding|brand prestige|brand partnership|publishing platform|author services|self[- ]publishing services|book distribution|printing services|literary non[- ]?profit|membership organi[sz]ation|trade association|collective management|bookshop chain|corporate brand|consumer brand|foundation supporting|supports? (?:the arts|literature|emerging writers) through grants)\b/i;

const PUBLISHING_TARGET_PATTERN =
  /\b(publishing|publishers?|press|presses|author services|book[- ]?industry|imprints?|literary agenc)\b/i;

/**
 * Exact normalized names of the 27 publishing organisations from the archived Maya campaign,
 * so if any of them already exist inside Sponsors they move cleanly into Publishing Organisations
 * without ever reclassifying other Sponsors.
 */
const ARCHIVED_MAYA_PUBLISHING_ORG_NAMES = new Set<string>([
  'allison busby',
  'manhattan book group',
  'publish authority',
  'american publishing company',
  'wtaw press',
  'fbs publishing ltd',
  'bowker',
  'publishing push',
  'pegasus publishers',
  'salt publishing',
  'authoright',
  'nunabooks',
  'netgalley',
  'penguin publishing group',
  'harpercollins publishers uk',
  'vine publishing',
  'flame tree publishing',
  'whitefox publishing',
  'extraordinary books',
  'st martin s press',
  'st martins press',
  'collective ink books',
  'independent book publishers association ibpa',
  'publishers licensing services pls',
  'the conrad press ltd',
  'independent publishers of new england',
  'inpress ltd',
  'hachette uk',
]);

function normalizeOrgLookupName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').replace(/[\u2010-\u2015\u2212]/g, '-').trim();
}

export function isEmailSentStatus(status: LeadStatus): boolean {
  return SENT_STATUSES.has(status);
}

export function entryHasEmail(entry: ResearchEntry): boolean {
  if (entry.record.public_contact?.some((c) => c.kind === 'email' && c.value.includes('@'))) {
    return true;
  }
  if ((entry.record.key_contacts ?? []).some((kc) => Boolean(kc.email && kc.email.includes('@')))) {
    return true;
  }
  return false;
}

export function entryIsVerified(entry: ResearchEntry): boolean {
  return Boolean(
    entry.record.identity.identity_verified &&
      (entry.record.evidence?.length ?? 0) > 0 &&
      (entry.record.sources?.length ?? 0) > 0,
  );
}

export function isMayaOrEntrantsCampaign(
  projectName?: string | null,
  brief?: StructuredBrief | null,
): boolean {
  if (areTargetsSeparatedIntoAuthorsAndSponsors(brief)) {
    return true;
  }

  const titleText = `${projectName ?? ''} ${brief?.project?.name ?? ''}`.toLowerCase();
  const targets = brief?.targets ?? [];
  const allTargetText = targets
    .map((t) => `${t.target_type} ${t.description ?? ''}`)
    .join(' ')
    .toLowerCase();

  // Explicitly match campaigns about Entrants & Sponsors (e.g. "Maya Possible Entrants")
  // without falsely forcing unrelated campaigns (such as Press/PR or future projects)
  // into Authors / Sponsors / Publishing Organisations.
  if (/\b(?:possible\s+)?entrants?\b/i.test(titleText)) {
    return true;
  }

  // Only treat as an Authors + Sponsors campaign when the brief targets themselves
  // span both author/entrant targets and sponsor targets (or a target mentions both).
  const hasAuthorTarget = targets.some((t) =>
    AUTHOR_TARGET_PATTERN.test(`${t.target_type} ${t.description ?? ''}`),
  );
  const hasSponsorTarget = targets.some((t) =>
    SPONSOR_TARGET_PATTERN.test(`${t.target_type} ${t.description ?? ''}`),
  );
  if (hasAuthorTarget && hasSponsorTarget) {
    return true;
  }

  if (AUTHOR_TARGET_PATTERN.test(allTargetText) && SPONSOR_TARGET_PATTERN.test(allTargetText)) {
    return true;
  }

  return false;
}

export function areTargetsSeparatedIntoAuthorsAndSponsors(
  brief?: StructuredBrief | null,
): boolean {
  const targets = brief?.targets ?? [];
  if (targets.length !== 3) return false;
  const labels = new Set(targets.map((t) => t.target_type.trim().toLowerCase()));
  return (
    labels.has('authors') &&
    labels.has('sponsors') &&
    labels.has('publishing organisations')
  );
}

/**
 * Deterministic multi-signal analyzer classifying a MARCOM prospect as either an
 * Author (individual poet/writer/potential entrant) or a Sponsor (brand, foundation,
 * trust, publishing service, press, literary organisation, or sponsorship executive).
 */
export function classifyAuthorOrSponsor(
  entry: ResearchEntry,
  options?: { respectExistingSeparatedTag?: boolean },
): ProspectCategoryClassification {
  const r = entry.record;
  const name = normalizeText(r.identity.name || entry.seed.name || 'Unnamed prospect');
  const rawEntityKind = r.identity.entity_kind ?? entry.seed.entity_kind ?? 'unknown';
  const entityKind: 'person' | 'organisation' | 'unknown' =
    rawEntityKind === 'person' || rawEntityKind === 'organisation' ? rawEntityKind : 'unknown';
  const role = normalizeText(r.role || entry.seed.role);
  const org = normalizeText(r.organisation || entry.seed.organisation);
  const currentTargetId = r.brief_target_id || '';
  const currentTargetType = normalizeText(r.target_type);

  const isExactAuthorsTag =
    currentTargetId === AUTHORS_TARGET_ID && currentTargetType.toLowerCase() === 'authors';
  const isExactSponsorsTag =
    currentTargetId === SPONSORS_TARGET_ID && currentTargetType.toLowerCase() === 'sponsors';
  const isExactPublishingTag =
    currentTargetId === PUBLISHING_ORGS_TARGET_ID ||
    currentTargetType.toLowerCase() === PUBLISHING_ORGS_TARGET_LABEL.toLowerCase();
  const isArchivedMayaPublishingOrg =
    entityKind !== 'person' && ARCHIVED_MAYA_PUBLISHING_ORG_NAMES.has(normalizeOrgLookupName(name));

  // Publishing Organisations is strictly reserved for leads explicitly imported/assigned to
  // Publishing Organisations or matching the exact 27 publishing organisations from the archived Maya DB.
  if (isExactPublishingTag || isArchivedMayaPublishingOrg) {
    const { targetId, targetType } = targetMetaForCategory('publishing_organisations');
    return {
      recordId: r.record_id,
      name,
      entityKind,
      category: 'publishing_organisations',
      targetId,
      targetType,
      confidence: 'high',
      reason: isExactPublishingTag
        ? 'Assigned to Publishing Organisations'
        : 'Publishing organisation from archived Maya campaign',
      signals: ['Publishing Organisations category'],
      currentTargetId,
      currentTargetType: currentTargetType || targetType,
      needsUpdate:
        currentTargetId !== targetId || currentTargetType.toLowerCase() !== targetType.toLowerCase(),
      classifiedBy: 'deterministic',
    };
  }

  // Only trust persisted Authors / Sponsors assignments AFTER the campaign brief targets
  // have actually been separated into all 3 categories.
  if (options?.respectExistingSeparatedTag && (isExactAuthorsTag || isExactSponsorsTag)) {
    const category: MayaCategoryKey = isExactAuthorsTag ? 'authors' : 'sponsors';
    const { targetId, targetType } = targetMetaForCategory(category);
    return {
      recordId: r.record_id,
      name,
      entityKind,
      category,
      targetId,
      targetType,
      confidence: 'high',
      reason: `Saved as ${targetType} in MARCOM database`,
      signals: [`Database category: ${targetType}`],
      currentTargetId,
      currentTargetType: currentTargetType || targetType,
      needsUpdate: false,
      classifiedBy: 'deterministic',
    };
  }

  const summary = normalizeText(r.summary);
  const rationale = normalizeText(r.fit?.rationale);
  const relevance = normalizeText(r.reason_for_relevance);
  const bodyText = [
    summary,
    rationale,
    relevance,
    ...(r.background ?? []),
    ...(r.work_and_projects ?? []),
    ...(r.achievements ?? []),
    ...(r.industry_activity ?? []),
    entry.seed.notes ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  const urlsText = [
    ...(r.websites ?? []).map((w) => w.url),
    ...(r.social_profiles ?? []).map((s) => s.profile_url),
  ].join(' ');

  let authorScore = 0;
  let sponsorScore = 0;
  const authorSignals: string[] = [];
  const sponsorSignals: string[] = [];

  // 1. Primary signal: Entity kind (most Person prospects are Authors; most Organisation prospects are Sponsors).
  // Legacy target category names (like "Corporate Brands..." or "Publishing Technology...") are intentionally
  // IGNORED here because messy campaigns often have authors researched/imported inside sponsor-named buckets.
  if (entityKind === 'organisation') {
    sponsorScore += 6.0;
    sponsorSignals.push('Organisation profile (brand, press, foundation, or partner)');
  } else if (entityKind === 'person') {
    authorScore += 5.0;
    authorSignals.push('Individual person profile');
  }

  // 2. Organisation name detection (catches companies/brands/foundations even if entity_kind was mis-tagged as person/unknown)
  if (ORG_NAME_PATTERN.test(name)) {
    sponsorScore += entityKind === 'organisation' ? 3.0 : 7.0;
    sponsorSignals.push('Name indicates an organisation, brand, press, or foundation');
  }

  // 3. Role analysis (strongest disambiguator for individual persons)
  const hasAuthorRole = AUTHOR_ROLE_PATTERN.test(role);
  const hasSponsorRole = SPONSOR_ROLE_PATTERN.test(role);
  if (hasAuthorRole) {
    authorScore += 4.5;
    authorSignals.push(`Role identifies writer/poet ("${role}")`);
  }
  if (hasSponsorRole && !hasAuthorRole) {
    sponsorScore += 6.5;
    sponsorSignals.push(`Role indicates corporate sponsorship, CSR, or partnerships ("${role}")`);
  }

  // 4. Bio / Summary / Work / Evidence text signals
  // Only apply author text signals to non-organisations (publishing platforms & foundations often mention "self-published authors")
  if (entityKind !== 'organisation' && AUTHOR_TEXT_PATTERN.test(`${bodyText} ${urlsText}`)) {
    authorScore += 3.0;
    authorSignals.push('Profile mentions published books, poetry, or writing work');
  }
  if (SPONSOR_TEXT_PATTERN.test(bodyText)) {
    sponsorScore += entityKind === 'organisation' ? 2.5 : 2.0;
    sponsorSignals.push('Profile mentions sponsorship, CSR, grants, or publishing services');
  }

  // 5. Key contacts array (organisations typically list internal contacts)
  if ((r.key_contacts?.length ?? 0) > 0 && !hasAuthorRole && entityKind !== 'person') {
    sponsorScore += 2.0;
    sponsorSignals.push(`Lists ${r.key_contacts!.length} internal organisation key contact(s)`);
  }

  // 6. Self-employed / personal author brand hints
  if (
    entityKind === 'person' &&
    org &&
    /^(self[- ]?employed|independent|freelance|none|n\/a)$/i.test(org)
  ) {
    authorScore += 1.5;
    authorSignals.push('Independent/self-employed individual');
  }

  // 7. Unknown entity_kind tie-breaker: a clean human name without org words leans Author (low confidence -> AI verifies)
  if (
    entityKind === 'unknown' &&
    authorScore === 0 &&
    sponsorScore === 0 &&
    /^[A-Z][a-z'’-]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z'’-]+){1,2}$/.test(name)
  ) {
    authorScore += 1.5;
    authorSignals.push('Individual name format');
  }

  // Final verdict & confidence:
  // All non-Publishing-Organisation leads classify strictly into Authors (persons) or Sponsors (organisations).
  const isAuthor = authorScore > sponsorScore;
  const category: MayaCategoryKey = isAuthor ? 'authors' : 'sponsors';
  const margin = Math.abs(authorScore - sponsorScore);
  const { targetId, targetType } = targetMetaForCategory(category);

  let confidence: 'high' | 'medium' | 'low';
  if (margin >= 4.0) {
    confidence = 'high';
  } else if (margin >= 2.0) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  const winningSignals = isAuthor ? authorSignals : sponsorSignals;
  const reason =
    winningSignals.length > 0
      ? winningSignals.slice(0, 2).join('; ')
      : isAuthor
        ? 'Individual profile aligned with potential author entrants'
        : 'Organisation or partnership profile aligned with sponsors';

  const needsUpdate =
    currentTargetId !== targetId || currentTargetType.toLowerCase() !== targetType.toLowerCase();

  return {
    recordId: r.record_id,
    name,
    entityKind,
    category,
    targetId,
    targetType,
    confidence,
    reason,
    signals: winningSignals,
    currentTargetId,
    currentTargetType: currentTargetType || 'Uncategorized',
    needsUpdate,
    classifiedBy: 'deterministic',
  };
}

/**
 * Refines low-confidence / ambiguous prospect classifications in cheap batches of 20
 * using the configured triage LLM (Gemini 2.5 Flash on paid tier, Groq on free tier).
 * Never throws: gracefully keeps deterministic classification if the LLM is unavailable.
 */
export async function classifyProspectsWithAiRefinement(input: {
  entries: ResearchEntry[];
  llmProvider?: LLMProvider | null;
  refineAll?: boolean;
}): Promise<ProspectCategoryClassification[]> {
  const base = input.entries.map((entry) =>
    classifyAuthorOrSponsor(entry, { respectExistingSeparatedTag: false }),
  );
  if (!input.llmProvider || input.entries.length === 0) return base;

  const entryById = new Map(input.entries.map((e) => [e.record.record_id, e]));
  // Never overwrite explicitly assigned Publishing Organisations during Author vs. Sponsor AI refinement
  const toRefine = (
    input.refineAll
      ? base
      : base.filter((c) => c.confidence === 'low' || c.confidence === 'medium')
  ).filter((c) => c.category !== 'publishing_organisations');

  if (toRefine.length === 0) return base;

  const refinedById = new Map<string, { category: MayaCategoryKey; reason: string }>();
  const BATCH_SIZE = 20;

  for (let start = 0; start < toRefine.length; start += BATCH_SIZE) {
    const slice = toRefine.slice(start, start + BATCH_SIZE);
    const compactPayload = slice.map((item, idx) => {
      const entry = entryById.get(item.recordId);
      const r = entry?.record;
      return {
        index: idx,
        name: item.name,
        entity_kind: item.entityKind,
        role: r?.role ?? null,
        organisation: r?.organisation ?? null,
        summary: (r?.summary || r?.reason_for_relevance || '').slice(0, 220),
        work: (r?.work_and_projects ?? []).slice(0, 2).join('; ').slice(0, 160),
      };
    });

    try {
      const raw = await input.llmProvider.complete({
        system: [
          'You classify prospects for the Maya Poetry Book Awards into strictly one of two categories:',
          '- "authors": Individual people (entity_kind: "person") who are poets, writers, novelists, indie/self-published authors, debut authors, literary creatives, or individual entrants. Most individual people in this dataset are "authors" UNLESS their role is explicitly corporate sponsorship, CSR, grants, foundation, or brand partnerships.',
          '- "sponsors": Organisations (entity_kind: "organisation") — corporate brands, philanthropic trusts/foundations, publishing services/tech companies, presses, literary charities, bookshops, media outlets, universities — OR explicit corporate sponsorship/CSR/grants executives.',
          'Return JSON ONLY: {"items":[{"index":0,"category":"authors"|"sponsors","reason":"short 1-sentence reason"}]}',
        ].join('\n'),
        user: `Classify these ${compactPayload.length} prospects:\n${JSON.stringify(compactPayload)}`,
        maxTokens: 1600,
      });

      const parsed = extractJson(raw) as {
        items?: Array<{ index?: unknown; category?: unknown; reason?: unknown }>;
      };
      if (Array.isArray(parsed?.items)) {
        for (const out of parsed.items) {
          const idx = typeof out?.index === 'number' ? out.index : -1;
          const cat =
            typeof out?.category === 'string' ? out.category.trim().toLowerCase() : '';
          if (idx < 0 || idx >= slice.length) continue;
          if (cat !== 'authors' && cat !== 'sponsors') continue;
          const reason =
            typeof out.reason === 'string' && out.reason.trim()
              ? out.reason.trim().slice(0, 200)
              : cat === 'authors'
                ? 'Verified as an individual author/poet'
                : 'Verified as a potential sponsor or partner organisation';
          refinedById.set(slice[idx]!.recordId, {
            category: cat,
            reason,
          });
        }
      }
    } catch {
      // Keep deterministic fallback silently so database classification never fails mid-batch
    }
  }

  return base.map((item) => {
    const refined = refinedById.get(item.recordId);
    if (!refined) return item;
    const { targetId, targetType } = targetMetaForCategory(refined.category);
    return {
      ...item,
      category: refined.category,
      targetId,
      targetType,
      confidence: 'high',
      reason: refined.reason,
      needsUpdate:
        item.currentTargetId !== targetId ||
        item.currentTargetType.toLowerCase() !== targetType.toLowerCase(),
      classifiedBy: 'ai',
    };
  });
}

/**
 * Consolidates a campaign brief's targets into two crisp, separated categories:
 * `Authors` (person) and `Sponsors` (organisation), preserving existing geographies,
 * criteria, exclusions, objectives, and search preferences.
 */
export function buildAuthorsAndSponsorsBrief(brief: StructuredBrief): StructuredBrief {
  const existingTargets = brief.targets ?? [];
  const authorTargets = existingTargets.filter(
    (t) =>
      t.id === AUTHORS_TARGET_ID ||
      t.target_type.trim().toLowerCase() === 'authors' ||
      (AUTHOR_TARGET_PATTERN.test(t.target_type) &&
        !SPONSOR_TARGET_PATTERN.test(t.target_type) &&
        !PUBLISHING_TARGET_PATTERN.test(t.target_type)),
  );
  const publishingTargets = existingTargets.filter(
    (t) =>
      !authorTargets.includes(t) &&
      (t.id === PUBLISHING_ORGS_TARGET_ID ||
        t.target_type.trim().toLowerCase() === PUBLISHING_ORGS_TARGET_LABEL.toLowerCase() ||
        PUBLISHING_TARGET_PATTERN.test(t.target_type)),
  );
  const sponsorTargets = existingTargets.filter(
    (t) => !authorTargets.includes(t) && !publishingTargets.includes(t),
  );

  const mergeGeographies = (list: Target[]): string[] => {
    const set = new Set<string>();
    for (const t of list) {
      for (const g of t.geography ?? []) {
        if (g.trim()) set.add(g.trim());
      }
    }
    return [...set];
  };

  const mergeCriteria = <T extends { text: string }>(lists: T[][]): T[] => {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const list of lists) {
      for (const item of list) {
        const key = item.text.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out.slice(0, 8);
  };

  const allGeos = mergeGeographies(existingTargets);
  const authorGeos = mergeGeographies(authorTargets);
  const sponsorGeos = mergeGeographies(sponsorTargets);
  const publishingGeos = mergeGeographies(publishingTargets);

  const authorsTarget: Target = {
    id: AUTHORS_TARGET_ID,
    target_type: AUTHORS_TARGET_LABEL,
    entity_kind: 'person',
    description:
      authorTargets.length === 1 && authorTargets[0]?.description
        ? authorTargets[0].description
        : 'Independent poets, debut authors, and self-published writers who are potential entrants for the awards.',
    geography_mode: (authorGeos.length > 0 ? authorGeos : allGeos).length > 0 ? 'specified' : 'unrestricted',
    geography: authorGeos.length > 0 ? authorGeos : allGeos,
    qualification_criteria: mergeCriteria(authorTargets.map((t) => t.qualification_criteria ?? [])),
    exclusion_criteria: mergeCriteria(authorTargets.map((t) => t.exclusion_criteria ?? [])),
    priority: 'primary',
  };

  const sponsorsTarget: Target = {
    id: SPONSORS_TARGET_ID,
    target_type: SPONSORS_TARGET_LABEL,
    entity_kind: 'organisation',
    description:
      sponsorTargets.length === 1 && sponsorTargets[0]?.description
        ? sponsorTargets[0].description
        : 'Corporate brands with arts/culture CSR, philanthropic trusts & foundations, charitable grant-makers, and strategic sponsors.',
    geography_mode: (sponsorGeos.length > 0 ? sponsorGeos : allGeos).length > 0 ? 'specified' : 'unrestricted',
    geography: sponsorGeos.length > 0 ? sponsorGeos : allGeos,
    qualification_criteria: mergeCriteria(sponsorTargets.map((t) => t.qualification_criteria ?? [])),
    exclusion_criteria: mergeCriteria(sponsorTargets.map((t) => t.exclusion_criteria ?? [])),
    priority: 'primary',
  };

  const publishingTarget: Target = {
    id: PUBLISHING_ORGS_TARGET_ID,
    target_type: PUBLISHING_ORGS_TARGET_LABEL,
    entity_kind: 'organisation',
    description:
      publishingTargets.length === 1 && publishingTargets[0]?.description
        ? publishingTargets[0].description
        : 'Book publishers, independent & hybrid presses, publishing technology & author services platforms, distributors, and publishing trade associations.',
    geography_mode: (publishingGeos.length > 0 ? publishingGeos : allGeos).length > 0 ? 'specified' : 'unrestricted',
    geography: publishingGeos.length > 0 ? publishingGeos : allGeos,
    qualification_criteria: mergeCriteria(publishingTargets.map((t) => t.qualification_criteria ?? [])),
    exclusion_criteria: mergeCriteria(publishingTargets.map((t) => t.exclusion_criteria ?? [])),
    priority: 'primary',
  };

  return {
    ...brief,
    targets: [authorsTarget, sponsorsTarget, publishingTarget],
  };
}

/**
 * Preserves any saved custom Category Outreach Templates when consolidating categories
 * into `Authors`, `Sponsors`, and `Publishing Organisations`.
 */
export function remapCategoryTemplatesForAuthorsSponsors(
  settings: PersonalizationSettings,
): PersonalizationSettings['category_templates'] {
  const existing = settings.category_templates ?? {};
  const next = { ...existing };
  const authorKey = normalizeCategoryKey(AUTHORS_TARGET_LABEL);
  const sponsorKey = normalizeCategoryKey(SPONSORS_TARGET_LABEL);
  const publishingKey = normalizeCategoryKey(PUBLISHING_ORGS_TARGET_LABEL);

  if (!next[authorKey]) {
    const match = Object.values(existing).find(
      (tpl) =>
        tpl &&
        AUTHOR_TARGET_PATTERN.test(tpl.target_type) &&
        !SPONSOR_TARGET_PATTERN.test(tpl.target_type) &&
        !PUBLISHING_TARGET_PATTERN.test(tpl.target_type),
    );
    if (match) {
      next[authorKey] = {
        ...match,
        target_id: AUTHORS_TARGET_ID,
        target_type: AUTHORS_TARGET_LABEL,
        updated_at: new Date().toISOString(),
      };
    }
  }

  if (!next[publishingKey]) {
    const match = Object.values(existing).find(
      (tpl) => tpl && PUBLISHING_TARGET_PATTERN.test(tpl.target_type),
    );
    if (match) {
      next[publishingKey] = {
        ...match,
        target_id: PUBLISHING_ORGS_TARGET_ID,
        target_type: PUBLISHING_ORGS_TARGET_LABEL,
        updated_at: new Date().toISOString(),
      };
    }
  }

  if (!next[sponsorKey]) {
    const match = Object.values(existing).find(
      (tpl) =>
        tpl &&
        SPONSOR_TARGET_PATTERN.test(tpl.target_type) &&
        !PUBLISHING_TARGET_PATTERN.test(tpl.target_type),
    ) ?? Object.values(existing).find((tpl) => tpl && SPONSOR_TARGET_PATTERN.test(tpl.target_type));
    if (match) {
      next[sponsorKey] = {
        ...match,
        target_id: SPONSORS_TARGET_ID,
        target_type: SPONSORS_TARGET_LABEL,
        updated_at: new Date().toISOString(),
      };
    }
  }

  return next;
}

function buildMetricsForEntries(input: {
  id: string;
  label: string;
  description: string;
  entityKind: 'person' | 'organisation' | 'mixed';
  entries: ResearchEntry[];
}): CategoryMetrics {
  let sentOnly = 0;
  let engaged = 0;
  let qualified = 0;
  let personalized = 0;
  let toReview = 0;
  let moreResearch = 0;
  let rejected = 0;
  let verified = 0;
  let withEmail = 0;

  for (const entry of input.entries) {
    const status = resolveLeadStatus(entry);
    if (status === 'sent') sentOnly += 1;
    else if (status === 'engaged') engaged += 1;
    else if (status === 'qualified') qualified += 1;
    else if (status === 'personalized') personalized += 1;
    else if (status === 'more_research') moreResearch += 1;
    else if (status === 'rejected') rejected += 1;
    else toReview += 1;

    if (entryIsVerified(entry)) verified += 1;
    if (entryHasEmail(entry)) withEmail += 1;
  }

  const found = input.entries.length;
  const emailsSent = sentOnly + engaged + qualified;
  const sendRatePct = found > 0 ? Math.round((emailsSent / found) * 100) : 0;

  return {
    id: input.id,
    label: input.label,
    description: input.description,
    entityKind: input.entityKind,
    found,
    emailsSent,
    sentOnly,
    engaged,
    qualified,
    personalized,
    toReview,
    moreResearch,
    rejected,
    verified,
    withEmail,
    sendRatePct,
  };
}

function normalizeCategoryMatchKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\b([a-z]{4,})es\b/g, '$1')
    .replace(/\b([a-z]{4,})s\b/g, '$1');
}

const GENERIC_CATEGORY_LABELS = new Set([
  '',
  'general',
  'default',
  'other',
  'imported',
  'csv import',
  'uncategorized',
  'other / uncategorized',
]);

/**
 * Computes comprehensive real-time analytics for any MARCOM campaign, including:
 * - Total prospects found, total emails sent with MARCOM, engaged, qualified, personalized, to review
 * - Dynamic per-target-audience breakdown matching each project's real categories (works for 1 or N categories)
 * - Authors vs. Sponsors vs. Publishing Organisations classification when applicable
 */
export function computeCampaignAnalytics(input: {
  projectName?: string | null;
  brief?: StructuredBrief | null;
  research: ResearchEntry[];
  drafts?: PersonalizationEntry[];
}): CampaignAnalyticsSummary {
  const { projectName, brief, research, drafts = [] } = input;

  const overall = buildMetricsForEntries({
    id: 'overall',
    label: 'All Prospects',
    description: '',
    entityKind: 'mixed',
    entries: research,
  });

  const totalDraftsReady = drafts.filter((d) => Boolean(d.copy)).length;
  const responseRatePct =
    overall.emailsSent > 0
      ? Math.round(((overall.engaged + overall.qualified) / overall.emailsSent) * 100)
      : 0;

  // Dynamic per-target-audience breakdown matching each project's real configured categories
  const configuredTargets = brief?.targets ?? [];
  const entriesByCategoryId = new Map<string, ResearchEntry[]>();
  for (const target of configuredTargets) {
    entriesByCategoryId.set(target.id, []);
  }

  const assignmentByRecordId = new Map<string, { categoryId: string; categoryLabel: string }>();
  const unmappedEntries: ResearchEntry[] = [];

  for (const entry of research) {
    const entryTargetId = (entry.record.brief_target_id || '').trim();
    const entryTargetType = (entry.record.target_type || '').trim();
    const entryNormKey = normalizeCategoryMatchKey(entryTargetType);

    let matchedTarget = configuredTargets.find(
      (target) =>
        target.id === entryTargetId ||
        target.target_type.trim().toLowerCase() === entryTargetType.toLowerCase() ||
        (entryNormKey.length >= 3 &&
          normalizeCategoryMatchKey(target.target_type) === entryNormKey),
    );

    // If a project has only 1 configured category (e.g. a Press-only project),
    // keep all leads inside that single category unless the project defines multiple categories.
    if (!matchedTarget && configuredTargets.length === 1) {
      matchedTarget = configuredTargets[0];
    }

    if (matchedTarget) {
      entriesByCategoryId.get(matchedTarget.id)?.push(entry);
      assignmentByRecordId.set(entry.record.record_id, {
        categoryId: matchedTarget.id,
        categoryLabel: matchedTarget.target_type,
      });
    } else {
      unmappedEntries.push(entry);
    }
  }

  const targetCategories: CategoryMetrics[] = configuredTargets.map((target) =>
    buildMetricsForEntries({
      id: target.id,
      label: target.target_type,
      description: target.description ?? '',
      entityKind: target.entity_kind === 'person' ? 'person' : 'organisation',
      entries: entriesByCategoryId.get(target.id) ?? [],
    }),
  );

  if (unmappedEntries.length > 0) {
    // Group any remaining unmapped entries by their stored target_type so nothing is silently omitted
    const byType = new Map<string, ResearchEntry[]>();
    for (const entry of unmappedEntries) {
      const rawType = entry.record.target_type?.trim() || '';
      const key = GENERIC_CATEGORY_LABELS.has(rawType.toLowerCase())
        ? projectName?.trim() || 'General'
        : rawType;
      const list = byType.get(key) ?? [];
      list.push(entry);
      byType.set(key, list);
    }
    for (const [label, list] of byType.entries()) {
      const id = `unmapped-${normalizeCategoryKey(label)}`;
      const entityKinds = new Set(list.map((e) => e.record.identity.entity_kind));
      const entityKind: 'person' | 'organisation' | 'mixed' =
        entityKinds.size === 1
          ? entityKinds.has('person')
            ? 'person'
            : 'organisation'
          : 'mixed';
      targetCategories.push(
        buildMetricsForEntries({
          id,
          label,
          description: 'Category derived from prospect records in this project',
          entityKind,
          entries: list,
        }),
      );
      for (const entry of list) {
        assignmentByRecordId.set(entry.record.record_id, {
          categoryId: id,
          categoryLabel: label,
        });
      }
    }
  }

  const targetCategoryAssignments: ProjectLeadCategoryAssignment[] = research.map((entry) => {
    const assigned = assignmentByRecordId.get(entry.record.record_id);
    const rawKind = entry.record.identity.entity_kind ?? entry.seed.entity_kind ?? 'unknown';
    return {
      recordId: entry.record.record_id,
      name: normalizeText(entry.record.identity.name || entry.seed.name || 'Unnamed prospect'),
      entityKind: rawKind === 'person' || rawKind === 'organisation' ? rawKind : 'unknown',
      categoryId: assigned?.categoryId ?? 'general',
      categoryLabel: assigned?.categoryLabel ?? (entry.record.target_type || 'General'),
      role: entry.record.role || entry.seed.role || null,
      organisation: entry.record.organisation || entry.seed.organisation || null,
    };
  });

  // Only trust existing Authors/Sponsors DB tags AFTER the campaign brief targets have actually
  // been separated into Authors & Sponsors; on messy unseparated projects, always analyze fresh
  // from each prospect's entity_kind (person vs organisation), role, name, and evidence.
  const targetsSeparated = areTargetsSeparatedIntoAuthorsAndSponsors(brief);
  const classifications = research.map((entry) =>
    classifyAuthorOrSponsor(entry, { respectExistingSeparatedTag: targetsSeparated }),
  );
  const authorIds = new Set(
    classifications.filter((c) => c.category === 'authors').map((c) => c.recordId),
  );
  const sponsorIds = new Set(
    classifications.filter((c) => c.category === 'sponsors').map((c) => c.recordId),
  );
  const publishingIds = new Set(
    classifications
      .filter((c) => c.category === 'publishing_organisations')
      .map((c) => c.recordId),
  );

  const authorsMetrics = buildMetricsForEntries({
    id: AUTHORS_TARGET_ID,
    label: AUTHORS_TARGET_LABEL,
    description: 'Individual poets, writers, and self-published authors (potential entrants)',
    entityKind: 'person',
    entries: research.filter((e) => authorIds.has(e.record.record_id)),
  });

  const sponsorsMetrics = buildMetricsForEntries({
    id: SPONSORS_TARGET_ID,
    label: SPONSORS_TARGET_LABEL,
    description: 'Corporate brands with arts CSR, philanthropic trusts, foundations & sponsors',
    entityKind: 'organisation',
    entries: research.filter((e) => sponsorIds.has(e.record.record_id)),
  });

  const publishingMetrics = buildMetricsForEntries({
    id: PUBLISHING_ORGS_TARGET_ID,
    label: PUBLISHING_ORGS_TARGET_LABEL,
    description: 'Book publishers, indie/hybrid presses, author services & publishing associations',
    entityKind: 'organisation',
    entries: research.filter((e) => publishingIds.has(e.record.record_id)),
  });

  const unsyncedProspectCount = classifications.filter((c) => c.needsUpdate).length;

  return {
    totalFound: overall.found,
    totalEmailsSent: overall.emailsSent,
    totalSentOnly: overall.sentOnly,
    totalEngaged: overall.engaged,
    totalQualified: overall.qualified,
    totalPersonalized: overall.personalized,
    totalToReview: overall.toReview,
    totalMoreResearch: overall.moreResearch,
    totalRejected: overall.rejected,
    totalVerified: overall.verified,
    totalWithEmail: overall.withEmail,
    totalDraftsReady,
    sendRatePct: overall.sendRatePct,
    responseRatePct,
    targetCategories,
    targetCategoryAssignments,
    authorsVsSponsors: {
      isApplicable: isMayaOrEntrantsCampaign(projectName, brief),
      targetsSeparated,
      needsDatabaseSync: !targetsSeparated || unsyncedProspectCount > 0,
      unsyncedProspectCount,
      authors: authorsMetrics,
      sponsors: sponsorsMetrics,
      publishingOrganisations: publishingMetrics,
      classifications,
    },
  };
}
