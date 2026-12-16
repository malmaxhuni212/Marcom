import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isDatabaseConfigured } from '@/db/env';
import type { ActorContext } from '@/db/local-actor';
import {
  getPersonalizationSettings as getDbPersonalizationSettings,
  savePersonalizationSettings as saveDbPersonalizationSettings,
} from '@/db/repositories/personalization-repository';
import {
  applyProspectCategoryAssignments,
  listResearch as listDbResearch,
  type ProspectCategoryAssignment,
} from '@/db/repositories/research-repository';
import { listResearch as listFileResearch } from '@/marcom/memory/research-store';
import {
  areTargetsSeparatedIntoAuthorsAndSponsors,
  AUTHORS_TARGET_ID,
  buildAuthorsAndSponsorsBrief,
  classifyAuthorOrSponsor,
  PUBLISHING_ORGS_TARGET_ID,
  remapCategoryTemplatesForAuthorsSponsors,
  SPONSORS_TARGET_ID,
} from '@/marcom/research/author-sponsor-classifier';
import { resolveProjectTargetForEntry } from '@/marcom/research/target-matching';
import {
  StructuredBriefSchema,
  type StructuredBrief,
  type Target,
} from '@/marcom/schemas/structured-brief';
import { validateResearchReadyConfiguration } from '@/marcom/validation/campaign-configuration';
import { summarizeResearch } from '@/marcom/research/review';
import { authorizeCampaignRequest } from '@/auth/access';
import {
  CampaignNotFoundError,
  CampaignVersionConflictError,
  archiveCampaign,
  findLatestHistoricalBriefWhere,
  getCampaign,
  updateCampaignConfiguration,
} from '@/db/repositories/campaign-repository';
import { JsonFileMemoryStore } from '@/marcom/memory/store';
import type { ResearchEntry } from '@/marcom/schemas/research-record';

type ProjectMemory = NonNullable<Awaited<ReturnType<typeof getCampaign>>>;

const UpdateConfigurationSchema = z.strictObject({
  structured_brief: StructuredBriefSchema,
  expected_revision: z.number().int().positive(),
});

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SEPARATED_MAYA_TARGET_IDS = new Set<string>([
  AUTHORS_TARGET_ID,
  SPONSORS_TARGET_ID,
  PUBLISHING_ORGS_TARGET_ID,
]);

function chooseBestRestoredTarget(targets: readonly Target[], entry: ResearchEntry): Target {
  const direct = resolveProjectTargetForEntry(targets, entry);
  if (direct) return direct;
  if (targets.length === 1) return targets[0]!;

  const entityKind = entry.record.identity.entity_kind;
  const hay = [
    entry.record.role,
    entry.record.organisation,
    entry.record.summary,
    entry.record.reason_for_relevance,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  let best = targets[0]!;
  let bestScore = -1;
  for (const target of targets) {
    let score = 0;
    if (target.entity_kind === entityKind) score += 3;
    const words = `${target.target_type} ${target.description}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4);
    for (const w of words) {
      if (hay.includes(w)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = target;
    }
  }
  return best;
}

/**
 * Ensures each campaign's `structured_brief.targets` and prospect `brief_target_id`/`target_type`
 * in PostgreSQL stay aligned as the single source of truth across Research, Prospects filters, and Analytics:
 * 1. If a non-Entrants campaign (e.g. Press) was accidentally overwritten with Authors/Sponsors/Publishing Orgs,
 *    rolls back to its original configured target(s) from `campaign_config_versions` and reassigns its leads.
 * 2. If the Maya Possible Entrants campaign has not yet persisted its 3 separated categories into PostgreSQL,
 *    persists them once so Find More Prospects, Prospects filters, and Analytics show identical categories.
 */
async function reconcileProjectCategoriesInDb(
  actor: ActorContext,
  campaignId: string,
  project: ProjectMemory,
  research: ResearchEntry[],
): Promise<{ project: ProjectMemory; research: ResearchEntry[] }> {
  const brief = project.structured_brief;
  if (!brief) return { project, research };

  const titleText = `${project.name ?? ''} ${brief.project.name ?? ''}`;
  const isEntrantsCampaign = /\b(?:possible\s+)?entrants?\b/i.test(titleText);
  const currentlySeparated = areTargetsSeparatedIntoAuthorsAndSponsors(brief);

  // Case A: Non-Entrants project (such as Maya Press) accidentally overwritten with Authors/Sponsors/Publishing Orgs
  if (!isEntrantsCampaign && currentlySeparated) {
    const historicalBrief = await findLatestHistoricalBriefWhere(
      actor,
      campaignId,
      (candidate) => !areTargetsSeparatedIntoAuthorsAndSponsors(candidate),
    );

    const fallbackLabel =
      project.name
        ?.replace(/^maya\s+/i, '')
        .replace(/\b(?:outreach|campaign|project)\b/gi, '')
        .trim() || 'Presses';

    const restoredTargets: Target[] =
      historicalBrief && historicalBrief.targets.length > 0
        ? historicalBrief.targets
        : [
            {
              id: 'target-press',
              target_type: fallbackLabel,
              entity_kind: 'organisation',
              description: brief.project.description || `${fallbackLabel} target contacts`,
              geography_mode: 'unrestricted',
              geography: [],
              qualification_criteria: [],
              exclusion_criteria: [],
              priority: 'primary',
            },
          ];

    const restoredBrief: StructuredBrief = {
      ...(historicalBrief ?? brief),
      project: brief.project,
      targets: restoredTargets,
    };

    await updateCampaignConfiguration(actor, campaignId, {
      structuredBrief: restoredBrief,
      expectedRevision: project.configuration_revision ?? 1,
      requestId: randomUUID(),
    });

    if (research.length > 0) {
      const assignments: ProspectCategoryAssignment[] = research.map((entry) => {
        const chosen = chooseBestRestoredTarget(restoredTargets, entry);
        return {
          recordId: entry.record.record_id,
          targetId: chosen.id,
          targetType: chosen.target_type,
        };
      });
      await applyProspectCategoryAssignments(actor, campaignId, assignments);
    }

    const refreshedProject = (await getCampaign(actor, campaignId)) ?? project;
    const refreshedResearch = await listDbResearch(actor, campaignId);
    return { project: refreshedProject, research: refreshedResearch };
  }

  // Case B: Maya Possible Entrants — keep brief targets and prospect assignments unified in PostgreSQL
  if (isEntrantsCampaign) {
    let changed = false;
    if (!currentlySeparated) {
      const separatedBrief = buildAuthorsAndSponsorsBrief(brief);
      await updateCampaignConfiguration(actor, campaignId, {
        structuredBrief: separatedBrief,
        expectedRevision: project.configuration_revision ?? 1,
        requestId: randomUUID(),
      });
      try {
        const currentSettings = await getDbPersonalizationSettings(actor, campaignId);
        const remapped = remapCategoryTemplatesForAuthorsSponsors(currentSettings);
        await saveDbPersonalizationSettings(actor, campaignId, {
          category_templates: remapped,
        });
      } catch {
        // Non-fatal
      }
      changed = true;
    }

    const unseparatedEntries = research.filter(
      (entry) => !SEPARATED_MAYA_TARGET_IDS.has((entry.record.brief_target_id || '').trim()),
    );
    if (unseparatedEntries.length > 0) {
      const assignments: ProspectCategoryAssignment[] = unseparatedEntries.map((entry) => {
        const classified = classifyAuthorOrSponsor(entry, {
          respectExistingSeparatedTag: currentlySeparated,
        });
        return {
          recordId: entry.record.record_id,
          targetId: classified.targetId,
          targetType: classified.targetType,
        };
      });
      await applyProspectCategoryAssignments(actor, campaignId, assignments);
      changed = true;
    }

    if (changed) {
      const refreshedProject = (await getCampaign(actor, campaignId)) ?? project;
      const refreshedResearch = await listDbResearch(actor, campaignId);
      return { project: refreshedProject, research: refreshedResearch };
    }
  }

  return { project, research };
}

/** Project detail: project memory (incl. structured brief) + saved research entries. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await authorizeCampaignRequest(req, id);
  if (!access.ok) return access.response;
  let project = null;
  let research: ResearchEntry[] = [];

  if (isDatabaseConfigured()) {
    try {
      project = await getCampaign(access.actor, id);
      if (project) {
        research = await listDbResearch(access.actor, id);
        if (!access.isGuest) {
          try {
            const reconciled = await reconcileProjectCategoriesInDb(
              access.actor,
              id,
              project,
              research,
            );
            project = reconciled.project;
            research = reconciled.research;
          } catch (reconcileErr) {
            console.warn(
              `Category reconciliation skipped for ${id}:`,
              reconcileErr instanceof Error ? reconcileErr.message : reconcileErr,
            );
            project = (await getCampaign(access.actor, id)) ?? project;
            research = await listDbResearch(access.actor, id);
          }
        }
      }
    } catch (e) {
      if (!access.allowFileFallback) throw e;
      console.warn(`Database error in GET /api/projects/${id}, falling back to JSON memory.`);
    }
  }

  if (!project) {
    if (!access.allowFileFallback) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    const store = new JsonFileMemoryStore();
    project = store.projects().find((p) => p.project_id === id) ?? null;
    if (project) {
      research = listFileResearch(id);
    }
  }

  if (!project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  return NextResponse.json(
    {
      project,
      research,
      research_summary: summarizeResearch(research),
    },
    {
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    },
  );
}

/** Replace the human-reviewed campaign configuration using optimistic concurrency. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await authorizeCampaignRequest(req, id, { permission: 'campaign:write' });
  if (!access.ok) return access.response;
  const parsed = UpdateConfigurationSchema.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'The campaign configuration is invalid.', field_errors: parsed.error.flatten().fieldErrors },
      { status: 400 },
    );
  }

  const readiness = validateResearchReadyConfiguration(parsed.data.structured_brief);
  if (!readiness.ok) {
    return NextResponse.json(
      { error: 'Complete the required campaign fields before saving.', field_errors: readiness.errors },
      { status: 422 },
    );
  }

  if (isDatabaseConfigured()) {
    try {
      const updated = await updateCampaignConfiguration(access.actor, id, {
        structuredBrief: parsed.data.structured_brief,
        expectedRevision: parsed.data.expected_revision,
        requestId: req.headers.get('x-request-id') ?? randomUUID(),
      });
      return NextResponse.json({ success: true, project: updated });
    } catch (error) {
      if (error instanceof CampaignNotFoundError) {
        return NextResponse.json({ error: error.message }, { status: 404 });
      }
      if (error instanceof CampaignVersionConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (!access.allowFileFallback) throw error;
      console.warn('Database error in PATCH /api/projects/[id], falling back to JSON memory.');
    }
  }

  if (!access.allowFileFallback) throw new Error('The authoritative database is unavailable.');
  const { updateProject } = await import('@/marcom/memory/project-store');
  const updated = updateProject(id, (current) => {
    if (current.configuration_revision !== parsed.data.expected_revision) {
      throw new Error(`Revision conflict: current revision is ${current.configuration_revision}, expected ${parsed.data.expected_revision}`);
    }
    return {
      ...current,
      name: parsed.data.structured_brief.project.name || current.name,
      summary: parsed.data.structured_brief.project.description || current.summary,
      structured_brief: parsed.data.structured_brief,
      target_definitions: parsed.data.structured_brief.targets.map((t) => ({
        target_type: t.target_type,
        definition: t.description,
        aliases: [],
      })),
      configuration_revision: current.configuration_revision + 1,
      configuration_updated_at: new Date().toISOString(),
    };
  });

  if (!updated) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, project: updated });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await authorizeCampaignRequest(req, id, { permission: 'campaign:delete' });
  if (!access.ok) return access.response;
  try {
    if (!id) {
      return NextResponse.json({ error: 'Project ID is required' }, { status: 400 });
    }

    let deletedFromDb = false;

    if (isDatabaseConfigured()) {
      try {
        deletedFromDb = await archiveCampaign(access.actor, id);
      } catch (e) {
        if (!access.allowFileFallback) throw e;
        console.warn(`Database error in DELETE /api/projects/${id}, attempting JSON memory delete.`);
      }
    }

    let deletedFromFile = false;
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');

      const memoryDir = path.join(process.cwd(), 'memory');
      const projectsFile = path.join(memoryDir, 'projects.json');

      if (fs.existsSync(projectsFile)) {
        const projects = JSON.parse(fs.readFileSync(projectsFile, 'utf8')) as Array<{ project_id?: string }>;
        const filtered = projects.filter((project) => project.project_id !== id);
        if (filtered.length !== projects.length) {
          fs.writeFileSync(projectsFile, JSON.stringify(filtered, null, 2), 'utf8');
          deletedFromFile = true;
        }
      }

      const origFile = path.join(memoryDir, `${id}-original.json`);
      if (fs.existsSync(origFile)) {
        fs.unlinkSync(origFile);
      }
    } catch {
      // Ignored if local file does not exist
    }

    if (!deletedFromDb && !deletedFromFile) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, message: 'Project deleted successfully' });
  } catch (error) {
    console.error(`Error deleting project ${params}:`, error);
    return NextResponse.json({ error: 'Failed to delete project' }, { status: 500 });
  }
}


