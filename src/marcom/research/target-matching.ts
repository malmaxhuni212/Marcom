import type { ResearchEntry } from '@/marcom/schemas/research-record';
import type { Target } from '@/marcom/schemas/structured-brief';

export function normalizeCategoryMatchKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\b([a-z]{4,})es\b/g, '$1')
    .replace(/\b([a-z]{4,})s\b/g, '$1');
}

/**
 * Single authoritative category resolver shared across:
 * - Analytics (`computeCampaignAnalytics`)
 * - Find more prospects (`ResearchDialog`)
 * - Prospects table & filter dialog (`ProspectsView` / `format.ts`)
 *
 * Guarantees lead counts and category filters are identical across every screen for every project.
 */
export function resolveProjectTargetForEntry(
  targets: readonly Target[] | null | undefined,
  entry: ResearchEntry,
): Target | undefined {
  if (!targets || targets.length === 0) return undefined;

  const entryTargetId = (entry.record.brief_target_id || '').trim();
  const entryTargetType = (entry.record.target_type || '').trim();
  const entryLower = entryTargetType.toLowerCase();
  const entryNormKey = normalizeCategoryMatchKey(entryTargetType);

  const byId = targets.find((target) => target.id === entryTargetId);
  if (byId) return byId;

  const byExactType = targets.find(
    (target) => target.target_type.trim().toLowerCase() === entryLower,
  );
  if (byExactType) return byExactType;

  if (entryNormKey.length >= 3) {
    const byNormalizedType = targets.find(
      (target) => normalizeCategoryMatchKey(target.target_type) === entryNormKey,
    );
    if (byNormalizedType) return byNormalizedType;
  }

  // If a project defines only 1 category (e.g. a Press-only project),
  // every lead in that project belongs to that single category.
  if (targets.length === 1) {
    return targets[0];
  }

  return undefined;
}
