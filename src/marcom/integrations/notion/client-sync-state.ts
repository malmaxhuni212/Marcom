import type { ResearchEntry } from '@/marcom/schemas/research-record';
import type { PersonalizationEntry } from '@/marcom/schemas/personalization';
import { resolveLeadStatus } from '@/marcom/research/status';

const SYNC_FINGERPRINT_PREFIX = 'marcom_notion_sync_fp_v1_';
const SYNC_SNAPSHOT_PREFIX = 'marcom_notion_sync_map_v1_';

export interface ProjectSyncFingerprintInput {
  brief?: unknown;
  configurationUpdatedAt?: string | null;
  research: ResearchEntry[];
  drafts: PersonalizationEntry[];
  sentIds?: Record<string, boolean>;
}

export interface StoredNotionSyncSnapshot {
  overallFingerprint: string;
  briefFingerprint: string;
  leadFingerprints: Record<string, string>;
}

function fastHash(payload: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x100001b3);
  }
  return `${payload.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

export function computeBriefSyncFingerprint(
  brief?: unknown,
  configurationUpdatedAt?: string | null,
): string {
  return fastHash(
    JSON.stringify({
      brief: brief ?? null,
      configAt: configurationUpdatedAt ?? null,
    }),
  );
}

export function computeLeadSyncFingerprint(
  entry: ResearchEntry,
  draft?: PersonalizationEntry,
  sentIds?: Record<string, boolean>,
): string {
  const recId = entry.record.record_id;
  const resolvedStatus = resolveLeadStatus(entry, sentIds);
  return fastHash(
    JSON.stringify({
      id: recId,
      name: entry.record.identity?.name ?? entry.seed?.name ?? '',
      role: entry.record.role ?? '',
      org: entry.record.organisation ?? '',
      loc: entry.record.location ?? '',
      country: entry.record.country ?? '',
      fitScore: entry.record.fit?.score ?? null,
      fitBand: entry.record.fit?.band ?? null,
      summary: entry.record.summary ?? '',
      leadStatus: resolvedStatus,
      relStatus: entry.relationship_status ?? null,
      revStatus: entry.review?.status ?? null,
      revNote: entry.review?.note ?? null,
      sent: Boolean(sentIds?.[recId] || entry.relationship_status === 'contacted'),
      sourcesCount: Array.isArray(entry.record.sources) ? entry.record.sources.length : 0,
      draftStatus: draft?.status ?? null,
      draftUpdatedAt: draft?.updated_at ?? draft?.generated_at ?? '',
      subject: draft?.copy?.subject_lines?.[0]?.text ?? '',
      email: draft?.copy?.email_body ?? '',
      linkedin: draft?.copy?.linkedin_message ?? '',
      followUp: draft?.copy?.follow_up_body ?? '',
      altOpening: draft?.copy?.alternative_opening ?? '',
    }),
  );
}

export function computeProjectSyncSnapshot(
  input: ProjectSyncFingerprintInput,
): StoredNotionSyncSnapshot {
  const { brief, configurationUpdatedAt, research, drafts, sentIds } = input;
  const briefFingerprint = computeBriefSyncFingerprint(brief, configurationUpdatedAt);

  const draftsByRecId = new Map<string, PersonalizationEntry>();
  for (const d of drafts) {
    draftsByRecId.set(d.record_id, d);
  }

  const leadFingerprints: Record<string, string> = {};
  const sortedResearch = [...research].sort((a, b) =>
    a.record.record_id.localeCompare(b.record.record_id),
  );

  for (const entry of sortedResearch) {
    const recId = entry.record.record_id;
    const pName = (entry.record.identity?.name || entry.seed?.name || '').trim().toLowerCase();
    const matchingDraft =
      draftsByRecId.get(recId) ||
      drafts.find((d) => d.prospect_name.trim().toLowerCase() === pName);
    leadFingerprints[recId] = computeLeadSyncFingerprint(entry, matchingDraft, sentIds);
  }

  const overallFingerprint = fastHash(
    JSON.stringify({
      b: briefFingerprint,
      l: leadFingerprints,
    }),
  );

  return {
    overallFingerprint,
    briefFingerprint,
    leadFingerprints,
  };
}

/**
 * Computes a deterministic string fingerprint of all project data that syncs to Notion.
 */
export function computeProjectSyncFingerprint(input: ProjectSyncFingerprintInput): string {
  return computeProjectSyncSnapshot(input).overallFingerprint;
}

export function getStoredNotionSyncSnapshot(
  projectId: string | null | undefined,
): StoredNotionSyncSnapshot | null {
  if (!projectId || typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(`${SYNC_SNAPSHOT_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredNotionSyncSnapshot;
    if (parsed && typeof parsed.overallFingerprint === 'string' && parsed.leadFingerprints) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function setStoredNotionSyncSnapshot(
  projectId: string | null | undefined,
  snapshot: StoredNotionSyncSnapshot,
): void {
  if (!projectId || typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(`${SYNC_FINGERPRINT_PREFIX}${projectId}`, snapshot.overallFingerprint);
    window.localStorage.setItem(`${SYNC_SNAPSHOT_PREFIX}${projectId}`, JSON.stringify(snapshot));
    window.dispatchEvent(
      new CustomEvent('marcom:notion-sync-fp-updated', {
        detail: { projectId, fingerprint: snapshot.overallFingerprint, snapshot },
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function getStoredNotionSyncFingerprint(projectId: string | null | undefined): string | null {
  if (!projectId || typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const snap = getStoredNotionSyncSnapshot(projectId);
    if (snap?.overallFingerprint) return snap.overallFingerprint;
    return window.localStorage.getItem(`${SYNC_FINGERPRINT_PREFIX}${projectId}`);
  } catch {
    return null;
  }
}

export function setStoredNotionSyncFingerprint(
  projectId: string | null | undefined,
  fingerprint: string,
): void {
  if (!projectId || typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(`${SYNC_FINGERPRINT_PREFIX}${projectId}`, fingerprint);
    window.dispatchEvent(
      new CustomEvent('marcom:notion-sync-fp-updated', {
        detail: { projectId, fingerprint },
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Determines which specific prospects (and whether the brief or deleted rows) have changed
 * since the last Notion sync, so we only sync changed leads instead of every lead.
 */
export function getChangedProspectsForSync<T extends ResearchEntry>(params: {
  allProspects: T[];
  drafts: PersonalizationEntry[];
  sentIds?: Record<string, boolean>;
  brief?: unknown;
  configurationUpdatedAt?: string | null;
  storedSnapshot: StoredNotionSyncSnapshot | null;
  notionProspectPageIds?: Record<string, string>;
  lastSyncedAt?: string | null;
  isInitialSync: boolean;
}): {
  changedProspects: T[];
  briefChanged: boolean;
  hasDeletedProspects: boolean;
  nextSnapshot: StoredNotionSyncSnapshot;
} {
  const {
    allProspects,
    drafts,
    sentIds,
    brief,
    configurationUpdatedAt,
    storedSnapshot,
    notionProspectPageIds = {},
    lastSyncedAt,
    isInitialSync,
  } = params;

  const nextSnapshot = computeProjectSyncSnapshot({
    brief,
    configurationUpdatedAt,
    research: allProspects,
    drafts,
    sentIds,
  });

  if (isInitialSync) {
    return {
      changedProspects: allProspects,
      briefChanged: true,
      hasDeletedProspects: false,
      nextSnapshot,
    };
  }

  const hasKnownPageIds = Object.keys(notionProspectPageIds).length > 0;

  if (!storedSnapshot) {
    const syncMs = lastSyncedAt ? Date.parse(lastSyncedAt) : 0;
    if (Number.isFinite(syncMs) && syncMs > 0) {
      const toleranceMs = 3000;
      const draftsByRecId = new Map<string, PersonalizationEntry>();
      for (const d of drafts) {
        draftsByRecId.set(d.record_id, d);
      }

      const cfgMs = configurationUpdatedAt ? Date.parse(configurationUpdatedAt) : 0;
      const briefChanged = Number.isFinite(cfgMs) && cfgMs > syncMs + toleranceMs;

      const currentIds = new Set(allProspects.map((p) => p.record.record_id));
      const hasDeletedProspects =
        hasKnownPageIds && Object.keys(notionProspectPageIds).some((id) => !currentIds.has(id));

      const changedProspects = allProspects.filter((p) => {
        const recId = p.record.record_id;
        if (hasKnownPageIds && !notionProspectPageIds[recId]) return true;
        const revMs = p.review?.reviewed_at ? Date.parse(p.review.reviewed_at) : 0;
        if (Number.isFinite(revMs) && revMs > syncMs + toleranceMs) return true;
        const resMs = p.record.researched_at ? Date.parse(p.record.researched_at) : 0;
        if (Number.isFinite(resMs) && resMs > syncMs + toleranceMs) return true;
        const pName = (p.record.identity?.name || p.seed?.name || '').trim().toLowerCase();
        const matchingDraft =
          draftsByRecId.get(recId) ||
          drafts.find((d) => d.prospect_name.trim().toLowerCase() === pName);
        const updMs = matchingDraft?.updated_at
          ? Date.parse(matchingDraft.updated_at)
          : matchingDraft?.generated_at
            ? Date.parse(matchingDraft.generated_at)
            : 0;
        if (Number.isFinite(updMs) && updMs > syncMs + toleranceMs) return true;
        return false;
      });

      return {
        changedProspects,
        briefChanged,
        hasDeletedProspects,
        nextSnapshot,
      };
    }

    return {
      changedProspects: allProspects,
      briefChanged: true,
      hasDeletedProspects: false,
      nextSnapshot,
    };
  }

  const briefChanged = nextSnapshot.briefFingerprint !== storedSnapshot.briefFingerprint;

  const currentIds = new Set(allProspects.map((p) => p.record.record_id));
  const previousIds = Object.keys(storedSnapshot.leadFingerprints);
  const hasDeletedProspects = previousIds.some((id) => !currentIds.has(id));

  const changedProspects = allProspects.filter((p) => {
    const recId = p.record.record_id;
    // If this prospect doesn't have a Notion page ID yet, or wasn't in the stored snapshot, or its fingerprint changed
    if (hasKnownPageIds && !notionProspectPageIds[recId]) return true;
    const prevFp = storedSnapshot.leadFingerprints[recId];
    if (!prevFp) return true;
    return nextSnapshot.leadFingerprints[recId] !== prevFp;
  });

  return {
    changedProspects,
    briefChanged,
    hasDeletedProspects,
    nextSnapshot,
  };
}

/**
 * Checks whether all local timestamps on the project are older than or equal to the server's `lastSyncedAt`,
 * used to initialize the fingerprint when opening an already-synced project on a fresh session.
 */
export function isProjectCleanAtLastSync(params: {
  lastSyncedAt?: string | null;
  syncedCount?: number | null;
  prospectPageIds?: Record<string, string> | null;
  configurationUpdatedAt?: string | null;
  research: ResearchEntry[];
  drafts: PersonalizationEntry[];
}): boolean {
  const {
    lastSyncedAt,
    syncedCount,
    prospectPageIds,
    configurationUpdatedAt,
    research,
    drafts,
  } = params;
  if (!lastSyncedAt) return false;
  const syncMs = Date.parse(lastSyncedAt);
  if (!Number.isFinite(syncMs) || syncMs <= 0) return false;

  if (prospectPageIds && Object.keys(prospectPageIds).length > 0) {
    if (research.some((r) => !prospectPageIds[r.record.record_id])) {
      return false;
    }
  } else if (typeof syncedCount === 'number' && syncedCount < research.length) {
    return false;
  }

  const toleranceMs = 3000;
  if (configurationUpdatedAt) {
    const cfgMs = Date.parse(configurationUpdatedAt);
    if (Number.isFinite(cfgMs) && cfgMs > syncMs + toleranceMs) return false;
  }

  for (const r of research) {
    const revMs = r.review?.reviewed_at ? Date.parse(r.review.reviewed_at) : 0;
    if (Number.isFinite(revMs) && revMs > syncMs + toleranceMs) return false;
    const resMs = r.record.researched_at ? Date.parse(r.record.researched_at) : 0;
    if (Number.isFinite(resMs) && resMs > syncMs + toleranceMs) return false;
  }

  for (const d of drafts) {
    const updMs = d.updated_at
      ? Date.parse(d.updated_at)
      : d.generated_at
        ? Date.parse(d.generated_at)
        : 0;
    if (Number.isFinite(updMs) && updMs > syncMs + toleranceMs) return false;
  }

  return true;
}
