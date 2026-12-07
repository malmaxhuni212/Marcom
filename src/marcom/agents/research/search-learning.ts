import type { ResearchEntry } from '../../schemas/research-record';
import {
  GRANULAR_RATING_CALIBRATION_PROMPT,
  getLeadRatingDefinition,
  normalizeLeadRatingScore,
  type LeadRatingScore,
} from '../../research/rating-scale';
import { normalizeDomain } from './source-preferences';

export interface RatedLeadExemplar {
  recordId: string;
  name: string;
  role: string | null;
  organisation: string | null;
  entityKind: 'person' | 'organisation';
  targetType: string;
  location: string | null;
  rating: LeadRatingScore;
  ratingLabel: string;
  ratingWeight: number;
  probabilityCue: string;
  agentDirective: string;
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
  /** All rated leads (1–10) with their individual graduated weights and directives. */
  ratedExemplars: RatedLeadExemplar[];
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
export function resolveLeadRating(entry: ResearchEntry | null | undefined): LeadRatingScore | null {
  if (!entry) return null;
  const raw = entry.lead_rating ?? entry.review?.rating ?? null;
  return normalizeLeadRatingScore(raw);
}

function toExemplar(entry: ResearchEntry, rating: LeadRatingScore): RatedLeadExemplar {
  const def = getLeadRatingDefinition(rating);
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
    ratingLabel: def.label,
    ratingWeight: def.weight,
    probabilityCue: def.probabilityCue,
    agentDirective: def.agentDirective,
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

  const ratedEntries: Array<{ entry: ResearchEntry; rating: LeadRatingScore; matchesTarget: boolean }> = [];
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
      ratedExemplars: [],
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

  // Preserve every rated exemplar across the full 1–10 spectrum, ordered by target match and signal weight magnitude
  const ratedExemplars = ratedEntries
    .slice()
    .sort((a, b) => {
      if (a.matchesTarget !== b.matchesTarget) return a.matchesTarget ? -1 : 1;
      const wDiff = Math.abs(getLeadRatingDefinition(b.rating).weight) - Math.abs(getLeadRatingDefinition(a.rating).weight);
      if (wDiff !== 0) return wDiff;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return (b.entry.record?.fit?.score ?? 0) - (a.entry.record?.fit?.score ?? 0);
    })
    .slice(0, 14)
    .map((item) => toExemplar(item.entry, item.rating));

  // Prioritize exemplars matching the active targetType first, then by exact rating strength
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
      return [`[${ex.rating}/10 ${ex.ratingLabel}]`, roleOrOrg || ex.name, note ? `(${note.slice(0, 90)})` : '']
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
    ratedExemplars,
    positiveExemplars,
    negativeExemplars,
    learnedPositiveKeywords,
    learnedAvoidPatterns,
    learnedPreferredDomains,
  };
}

/**
 * Returns additional query keywords learned strictly from high-priority leads (10 > 9 > 8,
 * falling back to 7 only if no 8–10 exist). Never optimizes queries around 5–6 leads.
 */
export function buildLearnedDiscoveryQueryTerms(
  summary: SearchSystemRatingSummary | null | undefined,
  iteration = 0,
): string {
  if (!summary || summary.positiveExemplars.length === 0) return '';
  // Prefer 8-10 rated leads (10 = gold standard, 9 = top-tier, 8 = high-priority) for active query steering
  const highPriority = summary.positiveExemplars.filter((ex) => ex.rating >= 8);
  const pool = highPriority.length > 0 ? highPriority : summary.positiveExemplars;

  // Build weighted role list so 10/10 appears 3x, 9/10 appears 2x, 8/10 appears 1x
  const weightedRoles: string[] = [];
  for (const ex of pool) {
    if (!ex.role || ex.role.trim().length < 3 || ex.role.trim().length > 45) continue;
    const copies = ex.rating === 10 ? 3 : ex.rating === 9 ? 2 : 1;
    for (let i = 0; i < copies; i += 1) {
      weightedRoles.push(ex.role.trim());
    }
  }
  if (weightedRoles.length > 0) {
    return weightedRoles[iteration % weightedRoles.length]!;
  }
  if (summary.learnedPositiveKeywords.length > 0) {
    return summary.learnedPositiveKeywords[iteration % summary.learnedPositiveKeywords.length]!;
  }
  return '';
}

/**
 * Builds structured granular 1–10 learning instructions for the Discovery LLM (`finalizeDiscovery`).
 * Passes every individual lead's exact numeric score (1–10), weight, probability cue, behavioral
 * directive, and user note instead of collapsing scores into coarse buckets.
 */
export function buildDiscoveryLearningPromptContext(
  summary: SearchSystemRatingSummary | null | undefined,
): {
  search_system_rating: string;
  scale_calibration_rules: string;
  rated_lead_signals: Array<{
    name: string;
    score: LeadRatingScore;
    rating: string;
    label: string;
    weight: number;
    probability_cue: string;
    directive: string;
    role: string | null;
    organisation: string | null;
    user_note: string | null;
    context: string;
  }>;
  find_more_like_these_high_rated_leads?: Array<{
    name: string;
    score: LeadRatingScore;
    rating: string;
    label: string;
    weight: number;
    directive: string;
    role: string | null;
    organisation: string | null;
    why_good_fit: string;
  }>;
  avoid_leads_similar_to_these_low_rated_leads?: Array<{
    name: string;
    score: LeadRatingScore;
    rating: string;
    label: string;
    weight: number;
    directive: string;
    role: string | null;
    organisation: string | null;
    why_poor_fit: string;
  }>;
  adaptive_selection_instruction: string;
} | null {
  if (!summary || summary.ratedCount === 0 || summary.ratedExemplars.length === 0) return null;

  const hasPositive = summary.positiveExemplars.length > 0;
  const hasNegative = summary.negativeExemplars.length > 0;

  return {
    search_system_rating: `${summary.averageRating}/10 across ${summary.ratedCount} human-rated leads (${summary.qualityLabel})`,
    scale_calibration_rules: GRANULAR_RATING_CALIBRATION_PROMPT,
    rated_lead_signals: summary.ratedExemplars.slice(0, 12).map((ex) => ({
      name: ex.name,
      score: ex.rating,
      rating: `${ex.rating}/10`,
      label: ex.ratingLabel,
      weight: ex.ratingWeight,
      probability_cue: ex.probabilityCue,
      directive: ex.agentDirective,
      role: ex.role,
      organisation: ex.organisation,
      user_note: ex.reviewerNote,
      context: ex.reason,
    })),
    ...(hasPositive
      ? {
          find_more_like_these_high_rated_leads: summary.positiveExemplars.slice(0, 5).map((ex) => ({
            name: ex.name,
            score: ex.rating,
            rating: `${ex.rating}/10`,
            label: ex.ratingLabel,
            weight: ex.ratingWeight,
            directive: ex.agentDirective,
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
            score: ex.rating,
            rating: `${ex.rating}/10`,
            label: ex.ratingLabel,
            weight: ex.ratingWeight,
            directive: ex.agentDirective,
            role: ex.role,
            organisation: ex.organisation,
            why_poor_fit: ex.reason,
          })),
        }
      : {}),
    adaptive_selection_instruction:
      'Apply EVERY lead rating individually using its exact 1–10 score, weight, and directive. Treat each step as a distinct probability/priority shift: 1/10 is a strict hard ban, 2/10 is ~95% skip, 3/10 is ~90% skip (rare viable exceptions allowed), 4/10 is ~70–75% skip, 5/10 is filler only, 6/10 is baseline acceptable, 7/10 is favored over 5–6, 8/10 actively guides sourcing, 9/10 is heavily weighted, and 10/10 is the gold-standard benchmark prioritized above all else.',
  };
}

/**
 * Builds a granular 1–10 prompt block for the Research Agent (`buildUserPrompt` in `agent.ts`)
 * passing each rated lead's exact numeric score, label, weight, behavioral directive, and notes.
 */
export function buildResearchAgentLearningPromptBlock(
  entries: ResearchEntry[] | undefined,
  targetType?: string,
): string | null {
  if (!entries || entries.length === 0) return null;
  const summary = computeSearchSystemRatingSummary(entries, targetType);
  if (summary.ratedCount === 0 || summary.ratedExemplars.length === 0) return null;

  const sortedByScoreDesc = [...summary.ratedExemplars]
    .sort((a, b) => b.rating - a.rating)
    .slice(0, 10);

  const lines: string[] = [
    `HUMAN SEARCH RATING FEEDBACK (MARCOM Search Score: ${summary.averageRating}/10 from ${summary.ratedCount} rated leads):`,
    GRANULAR_RATING_CALIBRATION_PROMPT,
    'INDIVIDUAL RATED LEAD BENCHMARKS (Apply each lead’s exact 1–10 score and directive when computing fit_score and fit_rationale — never collapse distinct scores):',
  ];

  for (const ex of sortedByScoreDesc) {
    const meta = [ex.role, ex.organisation].filter(Boolean).join(' @ ');
    const notePart =
      ex.reviewerNote && ex.reviewerNote.toLowerCase() !== 'rejected by user'
        ? ` | User note: "${ex.reviewerNote.slice(0, 140)}"`
        : ex.reason
          ? ` | Context: ${ex.reason.slice(0, 140)}`
          : '';
    lines.push(
      `- [${ex.rating}/10] ${ex.name}${meta ? ` (${meta})` : ''} — ${ex.ratingLabel} (weight ${ex.ratingWeight >= 0 ? '+' : ''}${ex.ratingWeight.toFixed(2)}, ${ex.probabilityCue}): ${ex.agentDirective}${notePart}`,
    );
  }

  return lines.join('\n');
}
