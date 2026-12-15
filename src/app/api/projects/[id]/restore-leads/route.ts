import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import { isDatabaseConfigured } from '@/db/env';
import {
  getCampaign,
  updateCampaignConfiguration,
} from '@/db/repositories/campaign-repository';
import {
  PUBLISHING_ORGS_TARGET_ID,
  PUBLISHING_ORGS_TARGET_LABEL,
} from '@/marcom/research/author-sponsor-classifier';
import {
  completeResearchRun,
  getNextBatchInfo,
  listResearch as listDbResearch,
  saveResearch as saveDbResearch,
  startResearchRun,
} from '@/db/repositories/research-repository';
import { MAX_IMPORT_LEADS } from '@/marcom/research/csv-import';
import {
  leadStatusToReviewAndRelationship,
  resolveLeadStatus,
  type LeadStatus,
} from '@/marcom/research/status';
import {
  LeadStatusEnum,
  ResearchRecordSchema,
  ReviewStatusSchema,
  type ResearchEntry,
} from '@/marcom/schemas/research-record';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

const RestoreEntryPayloadSchema = z.object({
  record: ResearchRecordSchema,
  seed: z
    .object({
      name: z.string().trim().min(1),
      entity_kind: z.enum(['person', 'organisation']).optional(),
      role: z.string().nullable().optional(),
      organisation: z.string().nullable().optional(),
      website: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
    })
    .passthrough(),
  qa: z
    .object({
      status: z.enum(['passed', 'needs_review', 'failed']).optional(),
      issues: z.array(z.unknown()).optional(),
    })
    .optional(),
  lead_status: LeadStatusEnum.optional(),
  lead_rating: z.number().int().min(1).max(10).nullable().optional(),
  relationship_status: z.string().nullable().optional(),
  model: z.string().optional(),
  review: z
    .object({
      status: ReviewStatusSchema.optional(),
      note: z.string().nullable().optional(),
      rating: z.number().int().min(1).max(10).nullable().optional(),
      reviewed_at: z.string().optional(),
      reviewed_by: z.string().optional(),
    })
    .passthrough()
    .optional(),
}).passthrough();

const RestoreLeadsRequestSchema = z.strictObject({
  entries: z.array(z.unknown()).min(1).max(MAX_IMPORT_LEADS),
  skipDuplicates: z.boolean().optional().default(true),
  targetId: z.string().trim().min(1).optional(),
  targetType: z.string().trim().min(1).optional(),
});

function normalizeNameKey(value: string | null | undefined): string {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function collectEmails(entry: ResearchEntry): string[] {
  const out: string[] = [];
  for (const c of entry.record.public_contact ?? []) {
    if (c.kind === 'email' && c.value.includes('@')) out.push(c.value.trim().toLowerCase());
  }
  for (const kc of entry.record.key_contacts ?? []) {
    if (kc.email && kc.email.includes('@')) out.push(kc.email.trim().toLowerCase());
  }
  return out;
}

const VALID_WEB_TYPES = new Set([
  'personal',
  'company',
  'author',
  'portfolio',
  'project',
  'official_profile',
  'other',
]);
const VALID_PLATFORMS = new Set([
  'linkedin',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'threads',
  'bluesky',
  'goodreads',
  'substack',
  'medium',
  'other',
]);
const VALID_CONTACT_KINDS = new Set([
  'email',
  'contact_form',
  'phone',
  'agent_or_representative',
  'other',
]);

function normalizeLegacyRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  const record = obj.record;
  if (!record || typeof record !== 'object') return raw;
  const rec = { ...(record as Record<string, unknown>) };
  const sources = Array.isArray(rec.sources) ? rec.sources : [];
  const fallbackSourceId =
    (sources[0] && typeof sources[0] === 'object' && typeof (sources[0] as { id?: unknown }).id === 'string'
      ? (sources[0] as { id: string }).id
      : null) || 'legacy-source-1';

  const ensureSourceIds = (items: unknown) => {
    if (!Array.isArray(items)) return [];
    return items.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const it = item as Record<string, unknown>;
      if (!Array.isArray(it.source_ids) || it.source_ids.length === 0) {
        return { ...it, source_ids: [fallbackSourceId] };
      }
      return item;
    });
  };

  if (Array.isArray(rec.websites)) {
    rec.websites = rec.websites
      .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object' && typeof (w as { url?: unknown }).url === 'string'))
      .map((w) => ({
        url: w.url,
        type: typeof w.type === 'string' && VALID_WEB_TYPES.has(w.type) ? w.type : 'other',
        title: typeof w.title === 'string' ? w.title : null,
      }));
  }

  rec.social_profiles = ensureSourceIds(rec.social_profiles).map((s) => {
    if (!s || typeof s !== 'object') return s;
    const sp = s as Record<string, unknown>;
    return {
      ...sp,
      platform: typeof sp.platform === 'string' && VALID_PLATFORMS.has(sp.platform) ? sp.platform : 'other',
    };
  });

  rec.public_contact = ensureSourceIds(rec.public_contact).map((c) => {
    if (!c || typeof c !== 'object') return c;
    const pc = c as Record<string, unknown>;
    return {
      ...pc,
      kind: typeof pc.kind === 'string' && VALID_CONTACT_KINDS.has(pc.kind) ? pc.kind : 'other',
    };
  });

  rec.key_contacts = ensureSourceIds(rec.key_contacts);
  rec.evidence = ensureSourceIds(rec.evidence);
  rec.qualification_assessment = ensureSourceIds(rec.qualification_assessment);

  return { ...obj, record: rec };
}

/**
 * POST /api/projects/[id]/restore-leads
 *
 * Imports pre-researched MARCOM `ResearchEntry[]` JSON records directly into PostgreSQL
 * at $0 AI cost while preserving exact `lead_status` (`sent`, `to_review`, `engaged`,
 * `qualified`, `rejected`, etc.), category (`brief_target_id` / `target_type`), emails,
 * websites, bios, and verified evidence.
 */
export async function POST(request: Request, { params }: RouteContext): Promise<NextResponse> {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, {
    permission: 'campaign:write',
  });
  if (!access.ok) return access.response;

  if (access.isGuest) {
    return NextResponse.json(
      { error: 'Importing MARCOM JSON leads requires a signed-in team workspace.' },
      { status: 403 },
    );
  }

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Restoring leads requires PostgreSQL persistence.' },
      { status: 503 },
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsedBody = RestoreLeadsRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: `Invalid MARCOM JSON payload (1–${MAX_IMPORT_LEADS} lead entries required).` },
      { status: 400 },
    );
  }

  const project = await getCampaign(access.actor, campaignId);
  if (!project?.structured_brief) {
    return NextResponse.json({ error: 'Project not found.' }, { status: 404 });
  }

  const { entries: rawEntries, skipDuplicates, targetId: overrideTargetId, targetType: overrideTargetType } =
    parsedBody.data;

  // Validate each ResearchEntry cleanly
  const validEntries: ResearchEntry[] = [];
  let invalidCount = 0;
  for (const raw of rawEntries) {
    const res = RestoreEntryPayloadSchema.safeParse(normalizeLegacyRecord(raw));
    if (res.success) {
      const d = res.data;
      validEntries.push({
        record: d.record,
        seed: {
          name: d.seed.name,
          entity_kind: d.seed.entity_kind ?? d.record.identity.entity_kind,
          ...(d.seed.role ? { role: d.seed.role } : {}),
          ...(d.seed.organisation ? { organisation: d.seed.organisation } : {}),
          ...(d.seed.website ? { website: d.seed.website } : {}),
          ...(d.seed.notes ? { notes: d.seed.notes } : {}),
        },
        qa: {
          status: d.qa?.status ?? 'passed',
          issues: [],
        },
        lead_status: d.lead_status,
        lead_rating: d.lead_rating ?? null,
        relationship_status:
          d.relationship_status === 'contacted' ||
          d.relationship_status === 'engaged' ||
          d.relationship_status === 'qualified'
            ? d.relationship_status
            : null,
        model: d.model || 'restored',
        searches: [],
        search_provider: 'manual_json_restore',
        search_request_ids: [],
        search_usage: { requests: 0, estimated_cost_usd: 0, latency_ms: 0 },
        search_warnings: [],
        review: d.review
          ? {
              project_id: campaignId,
              record_id: d.record.record_id,
              status: d.review.status ?? 'needs_review',
              note: d.review.note ?? null,
              rating: d.review.rating ?? d.lead_rating ?? null,
              reviewed_at: d.review.reviewed_at ?? new Date().toISOString(),
              reviewed_by: d.review.reviewed_by ?? 'user',
            }
          : undefined,
      });
    } else {
      invalidCount += 1;
    }
  }

  if (validEntries.length === 0) {
    return NextResponse.json(
      { error: 'No valid MARCOM prospect records found in the uploaded JSON file.' },
      { status: 400 },
    );
  }

  // Deduplicate against existing prospects in this campaign
  const existingEntries = await listDbResearch(access.actor, campaignId);
  const existingNames = new Set<string>();
  const existingEmails = new Set<string>();
  for (const existing of existingEntries) {
    const n1 = normalizeNameKey(existing.record.identity.name);
    const n2 = normalizeNameKey(existing.seed.name);
    if (n1) existingNames.add(n1);
    if (n2) existingNames.add(n2);
    for (const email of collectEmails(existing)) existingEmails.add(email);
  }

  const toImport: ResearchEntry[] = [];
  let skippedDuplicates = 0;
  const seenInBatchNames = new Set<string>();

  for (const entry of validEntries) {
    const nameKey = normalizeNameKey(entry.record.identity.name || entry.seed.name);
    const emails = collectEmails(entry);
    const isDup =
      (nameKey && (existingNames.has(nameKey) || seenInBatchNames.has(nameKey))) ||
      emails.some((e) => existingEmails.has(e));

    if (skipDuplicates && isDup) {
      skippedDuplicates += 1;
      continue;
    }
    if (nameKey) seenInBatchNames.add(nameKey);
    toImport.push(entry);
  }

  if (toImport.length === 0) {
    return NextResponse.json({
      success: true,
      importedCount: 0,
      skippedDuplicates,
      invalidCount,
      countsByStatus: {},
    });
  }

  let briefTargets = project.structured_brief.targets ?? [];

  // If the restored JSON includes Publishing Organisations leads and the campaign brief
  // doesn't yet have the Publishing Organisations category, add it cleanly.
  const hasIncomingPublishingOrgs = toImport.some(
    (e) =>
      e.record.brief_target_id === PUBLISHING_ORGS_TARGET_ID ||
      e.record.target_type.trim().toLowerCase() === PUBLISHING_ORGS_TARGET_LABEL.toLowerCase(),
  );
  const briefHasPublishingOrgs = briefTargets.some(
    (t) =>
      t.id === PUBLISHING_ORGS_TARGET_ID ||
      t.target_type.trim().toLowerCase() === PUBLISHING_ORGS_TARGET_LABEL.toLowerCase(),
  );
  if (hasIncomingPublishingOrgs && !briefHasPublishingOrgs) {
    const updatedBrief = {
      ...project.structured_brief,
      targets: [
        ...briefTargets,
        {
          id: PUBLISHING_ORGS_TARGET_ID,
          target_type: PUBLISHING_ORGS_TARGET_LABEL,
          entity_kind: 'organisation' as const,
          description:
            'Book publishers, independent & hybrid presses, publishing technology & author services platforms, distributors, and publishing trade associations.',
          geography_mode: 'unrestricted' as const,
          geography: [],
          qualification_criteria: [],
          exclusion_criteria: [],
          priority: 'primary' as const,
        },
      ],
    };
    try {
      await updateCampaignConfiguration(access.actor, campaignId, {
        structuredBrief: updatedBrief,
        expectedRevision: project.configuration_revision ?? 1,
        requestId: request.headers.get('x-request-id') ?? randomUUID(),
      });
      briefTargets = updatedBrief.targets;
    } catch {
      // Non-fatal: leads still save cleanly under target-publishing-organisations
    }
  }

  const defaultTarget =
    briefTargets.find((t) => t.id === overrideTargetId) ??
    briefTargets[0];

  const runTargetId =
    overrideTargetId ?? toImport[0]?.record.brief_target_id ?? defaultTarget?.id ?? 'target-authors';

  let importedCount = 0;
  const countsByStatus: Record<string, number> = {};
  const nowIso = new Date().toISOString();
  const CHUNK_SIZE = 50;

  for (let start = 0; start < toImport.length; start += CHUNK_SIZE) {
    const chunk = toImport.slice(start, start + CHUNK_SIZE);
    const batch = await getNextBatchInfo(access.actor, campaignId);
    const researchRunId = await startResearchRun(
      access.actor,
      campaignId,
      batch,
      chunk.length,
      runTargetId,
    );

    let chunkFailed = 0;
    try {
      for (const rawEntry of chunk) {
        const leadStatus: LeadStatus = resolveLeadStatus(rawEntry);
        const { reviewStatus, relationshipStatus } = leadStatusToReviewAndRelationship(leadStatus);
        const newRecordId = `rec-${randomUUID().slice(0, 12)}`;

        const entryTargetId =
          overrideTargetId || rawEntry.record.brief_target_id || defaultTarget?.id || 'target-authors';
        const entryTargetType =
          overrideTargetType || rawEntry.record.target_type || defaultTarget?.target_type || 'Authors';

        const prepared: ResearchEntry = {
          ...rawEntry,
          record: {
            ...rawEntry.record,
            record_id: newRecordId,
            project_id: campaignId,
            brief_target_id: entryTargetId,
            target_type: entryTargetType,
            researched_at: rawEntry.record.researched_at || nowIso,
          },
          batch_id: batch.batch_id,
          batch_number: batch.batch_number,
          lead_status: leadStatus,
          relationship_status: relationshipStatus,
          review: {
            project_id: campaignId,
            record_id: newRecordId,
            status: reviewStatus,
            note: rawEntry.review?.note ?? null,
            rating: rawEntry.lead_rating ?? rawEntry.review?.rating ?? null,
            reviewed_at: rawEntry.review?.reviewed_at ?? nowIso,
            reviewed_by: rawEntry.review?.reviewed_by ?? 'user',
          },
        };

        const saved = await saveDbResearch(
          access.actor,
          campaignId,
          researchRunId,
          prepared,
          undefined,
          { sourceMethod: 'manual', incrementJobCompleted: true },
        );

        if (saved) {
          importedCount += 1;
          countsByStatus[leadStatus] = (countsByStatus[leadStatus] ?? 0) + 1;
        } else {
          chunkFailed += 1;
        }
      }

      await completeResearchRun(access.actor, researchRunId, chunkFailed);
    } catch (error) {
      await completeResearchRun(access.actor, researchRunId, chunk.length).catch(() => undefined);
      throw error;
    }
  }

  return NextResponse.json({
    success: true,
    importedCount,
    skippedDuplicates,
    invalidCount,
    countsByStatus,
  });
}
