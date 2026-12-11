/**
 * Centralized 1–10 Granular Lead Rating Scale.
 *
 * Every individual integer score from 1 to 10 carries a distinct, graduated weight,
 * probability cue, UI tooltip label, and AI agent directive. Scores are NEVER
 * collapsed into coarse 2- or 3-tier buckets (1 != 3, 5 != 7, 8 != 10).
 */

export type LeadRatingScore = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

export type LeadRatingTone = 'critical' | 'low' | 'mid' | 'good' | 'high' | 'peak';

export interface LeadRatingDefinition {
  readonly score: LeadRatingScore;
  readonly shortLabel: string;
  readonly label: string;
  /** Signed priority weight in [-1.0, +1.0], strictly increasing from 1 to 10. */
  readonly weight: number;
  /** Short skip/priority cue displayed in tooltips and agent context. */
  readonly probabilityCue: string;
  /** Exact behavioral directive injected into Discovery & Research AI prompts. */
  readonly agentDirective: string;
  /** Concise explanation shown to the user when hovering or selecting this score. */
  readonly uiDescription: string;
  readonly tone: LeadRatingTone;
}

export const LEAD_RATING_SCALE: Readonly<Record<LeadRatingScore, LeadRatingDefinition>> = {
  1: {
    score: 1,
    shortLabel: 'Hard Exclude',
    label: 'Hard Exclude',
    weight: -1.0,
    probabilityCue: '100% skip — strict negative filter',
    agentDirective:
      'HARD EXCLUDE (1/10): Never search for, suggest, or qualify this type of lead under any circumstances. Treat its core profile, role, and organisation signals as a strict negative filter.',
    uiDescription:
      'Never search for, suggest, or qualify this type of lead under any circumstances. Treated as a strict negative filter.',
    tone: 'critical',
  },
  2: {
    score: 2,
    shortLabel: 'Strong Exclude',
    label: 'Strong Exclude',
    weight: -0.95,
    probabilityCue: '~95% skip',
    agentDirective:
      'STRONG EXCLUDE (2/10): Avoid almost entirely (~95% skip). Only reconsider if nearly every other attribute is an exceptional, unmistakable match.',
    uiDescription:
      'Avoid almost entirely (~95% skip). Only reconsidered if nearly every other attribute is an exceptional match.',
    tone: 'critical',
  },
  3: {
    score: 3,
    shortLabel: 'Soft Exclude',
    label: 'Soft Exclude / Rare Exception',
    weight: -0.9,
    probabilityCue: '~90% skip — rare exceptions only',
    agentDirective:
      'SOFT EXCLUDE / RARE EXCEPTION (3/10): Skip ~90% of the time. Only acceptable on the rare occasion where specific differentiating details make the lead genuinely viable.',
    uiDescription:
      'Skip ~90% of the time. Only acceptable on the rare occasion where specific differentiating details make a lead viable.',
    tone: 'low',
  },
  4: {
    score: 4,
    shortLabel: 'Below Threshold',
    label: 'Below Threshold',
    weight: -0.72,
    probabilityCue: '~70–75% skip',
    agentDirective:
      'BELOW THRESHOLD (4/10): Lean against (~70–75% skip). Noticeable gaps or misalignment; deprioritize unless stronger leads are unavailable.',
    uiDescription:
      'Lean against (~70–75% skip). Noticeable gaps or misalignment; deprioritized unless stronger leads are unavailable.',
    tone: 'low',
  },
  5: {
    score: 5,
    shortLabel: 'Borderline',
    label: 'Borderline Acceptable',
    weight: -0.15,
    probabilityCue: 'Minimum viable — filler only',
    agentDirective:
      'BORDERLINE ACCEPTABLE (5/10): Minimum viable fit. Acceptable as filler or secondary leads, but do NOT actively optimize search patterns around this profile.',
    uiDescription:
      'Minimum viable fit. Acceptable as secondary/filler leads, without optimizing future search queries around this profile.',
    tone: 'mid',
  },
  6: {
    score: 6,
    shortLabel: 'Baseline Good',
    label: 'Baseline Good',
    weight: 0.2,
    probabilityCue: 'Normal pipeline fit',
    agentDirective:
      'BASELINE GOOD (6/10): Solid, acceptable fit. Worth including in normal outreach pipelines at standard priority.',
    uiDescription:
      'Solid, acceptable fit. Included in normal outreach pipelines without heavy prioritization.',
    tone: 'mid',
  },
  7: {
    score: 7,
    shortLabel: 'Strong Fit',
    label: 'Strong Fit',
    weight: 0.5,
    probabilityCue: 'Favor over 5–6 leads',
    agentDirective:
      'STRONG FIT (7/10): Clearly relevant lead with good alignment. Favor similar profiles over 5–6 leads when selecting and scoring candidates.',
    uiDescription:
      'Clearly relevant with good alignment. MARCOM will favor similar profiles over 5–6 leads.',
    tone: 'good',
  },
  8: {
    score: 8,
    shortLabel: 'High-Priority',
    label: 'High-Priority Target',
    weight: 0.75,
    probabilityCue: 'Actively guide queries',
    agentDirective:
      'HIGH-PRIORITY TARGET (8/10): Very strong match. Actively use these lead patterns, roles, and niche signals to guide future research queries and rank candidates near the top.',
    uiDescription:
      'Very strong match. Actively used to guide future research queries and prioritize similar profiles.',
    tone: 'high',
  },
  9: {
    score: 9,
    shortLabel: 'Top-Tier',
    label: 'Top-Tier Target',
    weight: 0.9,
    probabilityCue: 'Heavily weight sourcing',
    agentDirective:
      'TOP-TIER TARGET (9/10): Near-ideal match. Heavily weight these attributes when sourcing, querying, and ranking new leads.',
    uiDescription:
      'Near-ideal match. Heavily weighted when sourcing and ranking new leads.',
    tone: 'high',
  },
  10: {
    score: 10,
    shortLabel: 'Ideal Benchmark',
    label: 'Ideal Benchmark',
    weight: 1.0,
    probabilityCue: 'Gold standard — top priority',
    agentDirective:
      'IDEAL BENCHMARK (10/10): Gold-standard lead profile. Prioritize finding lookalikes with these exact characteristics above all else.',
    uiDescription:
      'Gold-standard benchmark profile. MARCOM prioritizes finding lookalikes with these exact characteristics above all else.',
    tone: 'peak',
  },
};

export const LEAD_RATING_SCORES: readonly LeadRatingScore[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export function isValidLeadRatingScore(value: unknown): value is LeadRatingScore {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 10
  );
}

export function normalizeLeadRatingScore(value: number | null | undefined): LeadRatingScore | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 1 || rounded > 10) return null;
  return rounded as LeadRatingScore;
}

export function getLeadRatingDefinition(score: number): LeadRatingDefinition {
  const normalized = normalizeLeadRatingScore(score) ?? 5;
  return LEAD_RATING_SCALE[normalized];
}

/**
 * Converts either a 1–10 rating or a legacy 0–100 fit.score into a 1–10 LeadRatingScore.
 */
export function fitScoreToRating10(
  score: number | null | undefined,
  fallback: LeadRatingScore = 5,
): LeadRatingScore {
  if (score === null || score === undefined) return fallback;
  const n = Number(score);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 1;
  if (n <= 10) {
    return Math.max(1, Math.min(10, Math.round(n))) as LeadRatingScore;
  }
  return Math.max(1, Math.min(10, Math.round(n / 10))) as LeadRatingScore;
}

/**
 * Converts a 1–10 LeadRatingScore to the internal 10–100 scale stored in `record.fit.score`
 * for backward-compatible sorting alongside existing records.
 */
export function rating10ToFitScore(rating: number): number {
  const r = fitScoreToRating10(rating);
  return r * 10;
}

/**
 * Concise calibration rule injected into Discovery & Research system prompts so
 * every step on the 1–10 scale produces a distinct probability/priority shift.
 */
export const GRANULAR_RATING_CALIBRATION_PROMPT = [
  'GRANULAR 1–10 LEAD RATING SCALE (TREAT EVERY STEP AS A DISTINCT PROBABILITY/PRIORITY SHIFT — NEVER COLLAPSE INTO COARSE BUCKETS):',
  ...LEAD_RATING_SCORES.map((s) => {
    const def = LEAD_RATING_SCALE[s];
    return `- ${def.score}/10 [${def.label} | weight ${def.weight >= 0 ? '+' : ''}${def.weight.toFixed(2)} | ${def.probabilityCue}]: ${def.uiDescription}`;
  }),
  'CRITICAL CALIBRATION RULE: 1 != 3 (1 is an absolute hard ban, while 3 still allows ~10% rare viable exceptions), 5 != 7 (5 is filler only, 7 is actively favored), and 8 != 10 (10 is the gold-standard benchmark prioritized above all else).',
].join('\n');
