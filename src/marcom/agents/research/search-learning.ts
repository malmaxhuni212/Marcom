import type { ResearchEntry } from '../../schemas/research-record';
import { normalizeDomain } from './source-preferences';

export interface RatedLeadExemplar {
  recordId: string;
  name: string;
  role: string | null;
  organisation: string | null;
  entityKind: 'person' | 'organisation';
  targetType: string;
  location: string | null;
  rating: number;
  fitScore: number;
  reason: string;
  reviewerNote: string | null;
  domain: string | null;
  highlights: string[];
}

export interface SearchSystemRatingSummary {
  ratedCount: number;
  totalLeads: number;
  averageRating: number | null;
  highFitCount: number;
  neutralCount: number;
  lowFitCount: number;
  qualityBand: 'excellent' | 'strong' | 'calibrating' | 'needs_refinement' | 'unrated';
  qualityLabel: string;
  positiveExemplars: RatedLeadExemplar[];
  negativeExemplars: RatedLeadExemplar[];
  learnedPositiveKeywords: string[];
  learnedAvoidPatterns: string[];
  learnedPreferredDomains: string[];
}

const GENERIC_SOCIAL_DOMAINS = new Set([
  'linkedin.com',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'tiktok.com',
  'youtube.com',
  'substack.com',
  'medium.com',
  'goodreads.com',
  'wikipedia.org',
]);

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'have',
  'has',
  'are',
  'was',
  'were',
  'been',
  'their',
  'they',
  'them',
  'into',
  'about',
  'over',
  'more',
  'also',
  'other',
  'some',
  'such',
  'than',
  'then',
  'when',
  'where',
  'which',
  'while',
  'who',
  'will',
  'would',
  'could',
  'should',
  'based',
  'united',
  'kingdom',
  'states',
  'person',
  'organisation',
  'company',
  'lead',
  'prospect',
  'rejected',
  'user',
  'good',
  'great',
  'bad',
  'poor',
]);

/**
 * Returns the validated integer rating (1..10) for a research entry, or null if unrated.
 */
export function resolveLeadRating(entry: ResearchEntry | null | undefined): number | null {
  if (!entry) return null;
  const raw = entry.lead_rating ?? entry.review?.rating ?? null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < 1 || rounded > 10) return null;
  return rounded;
}

function toExemplar(entry: ResearchEntry, rating: number): RatedLeadExemplar {
  const rec = entry.record;
  const name = (rec.identity?.name || entry.seed?.name || 'Unnamed Lead').trim();
  const primaryWebsite = rec.websites?.[0]?.url || entry.seed?.website || rec.sources?.[0]?.url || '';
  const domain = normalizeDomain(primaryWebsite);
  const cleanDomain = domain && !GENERIC_SOCIAL_DOMAINS.has(domain) ? domain : null;

  const reviewerNote = entry.review?.note?.trim() || null;
  const reason =
    reviewerNote && reviewerNote.toLowerCase() !== 'rejected by user'
      ? reviewerNote
      : (rec.reason_for_relevance || rec.fit?.rationale || rec.summary || '').slice(0, 220);

  const highlights = [
    ...(rec.work_and_projects ?? []).slice(0, 2),
    ...(rec.achievements ?? []).slice(0, 1),
    ...(rec.industry_activity ?? []).slice(0, 1),
  ]
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);

  return {
    recordId: rec.record_id,
    name,
    role: rec.role || entry.seed?.role || null,
    organisation: rec.organisation || entry.seed?.organisation || null,
    entityKind: rec.identity?.entity_kind ?? 'person',
    targetType: rec.target_type || 'General',
    location: rec.location || rec.country || null,
    rating,
    fitScore: rec.fit?.score ?? 50,
    reason,
    reviewerNote,
    domain: cleanDomain,
    highlights,
  };
}

function extractSalientPhrases(exemplars: RatedLeadExemplar[], maxPhrases = 6): string[] {
  const phrases: string[] = [];
  const seen = new Set<string>();

  for (const ex of exemplars) {
    const candidates = [ex.role, ex.organisation, ex.reviewerNote].filter(
      (v): v is string => Boolean(v && v.trim().length >= 3),
    );
    for (const raw of candidates) {
      const cleaned = raw
        .replace(/[^\w\s&-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned || cleaned.toLowerCase() === 'rejected by user') continue;
      const words = cleaned
        .split(' ')
        .filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()));
      if (words.length === 0) continue;
      const phrase = words.slice(0, 4).join(' ');
      const key = phrase.toLowerCase();
      if (phrase.length >= 4 && !seen.has(key)) {
        seen.add(key);
        phrases.push(phrase);
        if (phrases.length >= maxPhrases) return phrases;
      }
    }
  }

  return phrases;
}

/**
 * Aggregates all 1-10 lead ratings in a project (optionally scoped or prioritized by targetType)
 * into a SearchSystemRatingSummary that both displays MARCOM Search System performance
 * and trains future discovery & evaluation queries.
 */
export function computeSearchSystemRatingSummary(
  entries: ResearchEntry[],
  targetType?: string,
): SearchSystemRatingSummary {
  const normalizedTarget = targetType?.trim().toLowerCase() || '';

  const ratedEntries: Array<{ entry: ResearchEntry; rating: number; matchesTarget: boolean }> = [];
  for (const entry of entries) {
    const rating = resolveLeadRating(entry);
    if (rating === null) continue;
    const entryTarget = (entry.record?.target_type || '').trim().toLowerCase();
    const matchesTarget =
      !normalizedTarget ||
      entryTarget === normalizedTarget ||
      entryTarget.includes(normalizedTarget) ||
      normalizedTarget.includes(entryTarget);
    ratedEntries.push({ entry, rating, matchesTarget });
  }

  const ratedCount = ratedEntries.length;
  const totalLeads = entries.length;

  if (ratedCount === 0) {
    return {
      ratedCount: 0,
      totalLeads,
      averageRating: null,
      highFitCount: 0,
      neutralCount: 0,
      lowFitCount: 0,
      qualityBand: 'unrated',
      qualityLabel: 'Not rated yet — rate leads 1–10 to train search',
      positiveExemplars: [],
      negativeExemplars: [],
      learnedPositiveKeywords: [],
      learnedAvoidPatterns: [],
      learnedPreferredDomains: [],
    };
  }

  let sum = 0;
  let highFitCount = 0;
  let neutralCount = 0;
  let lowFitCount = 0;

  for (const item of ratedEntries) {
    sum += item.rating;
    if (item.rating >= 7) highFitCount += 1;
    else if (item.rating >= 5) neutralCount += 1;
    else lowFitCount += 1;
  }

  const averageRating = Math.round((sum / ratedCount) * 10) / 10;

  let qualityBand: SearchSystemRatingSummary['qualityBand'] = 'calibrating';
  let qualityLabel = 'Calibrating Search Model';
  if (averageRating >= 8.0) {
    qualityBand = 'excellent';
    qualityLabel = 'Excellent Search Precision';
  } else if (averageRating >= 6.5) {
    qualityBand = 'strong';
    qualityLabel = 'Strong Search Fit';
  } else if (averageRating >= 4.5) {
    qualityBand = 'calibrating';
    qualityLabel = 'Moderate Fit — Refining Search';
  } else {
    qualityBand = 'needs_refinement';
    qualityLabel = 'Low Fit — Pivoting Search Criteria';
  }

  // Prioritize exemplars matching the active targetType first, then by extremity of rating
  const positiveExemplars = ratedEntries
    .filter((item) => item.rating >= 7)
    .sort((a, b) => {
      if (a.matchesTarget !== b.matchesTarget) return a.matchesTarget ? -1 : 1;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return (b.entry.record?.fit?.score ?? 0) - (a.entry.record?.fit?.score ?? 0);
    })
    .slice(0, 8)
    .map((item) => toExemplar(item.entry, item.rating));

  const negativeExemplars = ratedEntries
    .filter((item) => item.rating <= 4)
    .sort((a, b) => {
      if (a.matchesTarget !== b.matchesTarget) return a.matchesTarget ? -1 : 1;
      if (a.rating !== b.rating) return a.rating - b.rating;
      return (a.entry.record?.fit?.score ?? 0) - (b.entry.record?.fit?.score ?? 0);
    })
    .slice(0, 8)
    .map((item) => toExemplar(item.entry, item.rating));

  const learnedPositiveKeywords = extractSalientPhrases(positiveExemplars, 6);
  const learnedAvoidPatterns = negativeExemplars
    .map((ex) => {
      const roleOrOrg = [ex.role, ex.organisation].filter(Boolean).join(' at ');
      const note =
        ex.reviewerNote && ex.reviewerNote.toLowerCase() !== 'rejected by user'
          ? ex.reviewerNote
          : ex.reason;
      return [roleOrOrg || ex.name, note ? `(${note.slice(0, 90)})` : '']
        .filter(Boolean)
        .join(' ');
    })
    .filter(Boolean)
    .slice(0, 5);

  const learnedPreferredDomains = [
    ...new Set(
      positiveExemplars
        .filter((ex) => ex.rating >= 8 && ex.domain)
        .map((ex) => ex.domain!),
    ),
  ].slice(0, 5);

  return {
    ratedCount,
    totalLeads,
    averageRating,
    highFitCount,
    neutralCount,
    lowFitCount,
    qualityBand,
    qualityLabel,
    positiveExemplars,
    negativeExemplars,
    learnedPositiveKeywords,
    learnedAvoidPatterns,
    learnedPreferredDomains,
  };
}

/**
 * Returns additional query keywords learned from 7-10 rated leads so `buildDiscoveryQuery`
 * actively searches for more leads like the user's highest-rated leads.
 */
export function buildLearnedDiscoveryQueryTerms(
  summary: SearchSystemRatingSummary | null | undefined,
  iteration = 0,
): string {
  if (!summary || summary.positiveExemplars.length === 0) return '';
  const topRoles = summary.positiveExemplars
    .map((ex) => ex.role)
    .filter((r): r is string => Boolean(r && r.trim().length >= 3 && r.trim().length <= 45));
  if (topRoles.length > 0) {
    return topRoles[iteration % topRoles.length]!;
  }
  if (summary.learnedPositiveKeywords.length > 0) {
    return summary.learnedPositiveKeywords[iteration % summary.learnedPositiveKeywords.length]!;
  }
  return '';
}

/**
 * Builds structured learning instructions for the Discovery LLM (`finalizeDiscovery`)
 * so it selects candidates similar to 7-10 rated leads and filters out candidates similar to 1-4 rated leads.
 */
export function buildDiscoveryLearningPromptContext(
  summary: SearchSystemRatingSummary | null | undefined,
): {
  search_system_rating: string;
  find_more_like_these_high_rated_leads?: Array<{
    name: string;
    rating: string;
    role: string | null;
    organisation: string | null;
    why_good_fit: string;
  }>;
  avoid_leads_similar_to_these_low_rated_leads?: Array<{
    name: string;
    rating: string;
    role: string | null;
    organisation: string | null;
    why_poor_fit: string;
  }>;
  adaptive_selection_instruction?: string;
} | null {
  if (!summary || summary.ratedCount === 0) return null;

  const hasPositive = summary.positiveExemplars.length > 0;
  const hasNegative = summary.negativeExemplars.length > 0;
  if (!hasPositive && !hasNegative) return null;

  return {
    search_system_rating: `${summary.averageRating}/10 across ${summary.ratedCount} human-rated leads (${summary.qualityLabel})`,
    ...(hasPositive
      ? {
          find_more_like_these_high_rated_leads: summary.positiveExemplars.slice(0, 5).map((ex) => ({
            name: ex.name,
            rating: `${ex.rating}/10`,
            role: ex.role,
            organisation: ex.organisation,
            why_good_fit: ex.reason,
          })),
        }
      : {}),
    ...(hasNegative
      ? {
          avoid_leads_similar_to_these_low_rated_leads: summary.negativeExemplars.slice(0, 5).map((ex) => ({
            name: ex.name,
            rating: `${ex.rating}/10`,
            role: ex.role,
            organisation: ex.organisation,
            why_poor_fit: ex.reason,
          })),
        }
      : {}),
    adaptive_selection_instruction: [
      hasPositive
        ? 'PRIORITIZE extracting candidates from the search results whose role, seniority, niche, and organisation profile closely resemble the high-rated (7-10/10) leads above.'
        : '',
      hasNegative
        ? 'STRICTLY AVOID extracting candidates from the search results whose profile, role, or organisation type is similar to the low-rated (1-4/10) leads above.'
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/**
 * Builds a prompt block for the Research Agent (`buildUserPrompt` in `agent.ts`)
 * so the model calibrates fit scoring and relevance assessment based on the user's 1-10 lead ratings.
 */
export function buildResearchAgentLearningPromptBlock(
  entries: ResearchEntry[] | undefined,
  targetType?: string,
): string | null {
  if (!entries || entries.length === 0) return null;
  const summary = computeSearchSystemRatingSummary(entries, targetType);
  if (summary.ratedCount === 0) return null;

  const lines: string[] = [
    `HUMAN SEARCH RATING FEEDBACK (MARCOM Search Score: ${summary.averageRating}/10 from ${summary.ratedCount} rated leads):`,
  ];

  if (summary.positiveExemplars.length > 0) {
    lines.push('HIGH-RATED LEADS (7-10/10 — User wants MORE leads like these; score similar profiles higher on fit_score):');
    for (const ex of summary.positiveExemplars.slice(0, 4)) {
      const meta = [ex.role, ex.organisation].filter(Boolean).join(' @ ');
      lines.push(
        `- [${ex.rating}/10] ${ex.name}${meta ? ` (${meta})` : ''}: ${ex.reason.slice(0, 160)}`,
      );
    }
  }

  if (summary.negativeExemplars.length > 0) {
    lines.push('LOW-RATED LEADS (1-4/10 — User wants to AVOID leads like these; penalize similar profiles on fit_score and flag in fit_rationale):');
    for (const ex of summary.negativeExemplars.slice(0, 4)) {
      const meta = [ex.role, ex.organisation].filter(Boolean).join(' @ ');
      lines.push(
        `- [${ex.rating}/10] ${ex.name}${meta ? ` (${meta})` : ''}: ${ex.reason.slice(0, 160)}`,
      );
    }
  }

  return lines.join('\n');
}
