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
  getPersonalizationSettings as getDbPersonalizationSettings,
  listPersonalizations as listDbPersonalizations,
  savePersonalizationSettings as saveDbPersonalizationSettings,
} from '@/db/repositories/personalization-repository';
import {
  applyProspectCategoryAssignments,
  listResearch as listDbResearch,
  type ProspectCategoryAssignment,
} from '@/db/repositories/research-repository';
import { resolveImportTriageProvider } from '@/marcom/ai/provider-factory';
import { enforceRequestedModelAccess } from '@/marcom/ai/tier';
import {
  areTargetsSeparatedIntoAuthorsAndSponsors,
  AUTHORS_TARGET_ID,
  AUTHORS_TARGET_LABEL,
  buildAuthorsAndSponsorsBrief,
  classifyProspectsWithAiRefinement,
  computeCampaignAnalytics,
  remapCategoryTemplatesForAuthorsSponsors,
  SPONSORS_TARGET_ID,
  SPONSORS_TARGET_LABEL,
  type MayaCategoryKey,
  type ProspectCategoryClassification,
} from '@/marcom/research/author-sponsor-classifier';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

const CategorizeEntrantsRequestSchema = z.strictObject({
  mode: z.enum(['separate_and_analyze', 'override_prospects']).default('separate_and_analyze'),
  useAiRefinement: z.boolean().optional().default(true),
  useAiForAll: z.boolean().optional().default(false),
  overrides: z.record(z.string(), z.enum(['authors', 'sponsors'])).optional(),
});

function assignmentForCategory(
  recordId: string,
  category: MayaCategoryKey,
): ProspectCategoryAssignment {
  return category === 'authors'
    ? { recordId, targetId: AUTHORS_TARGET_ID, targetType: AUTHORS_TARGET_LABEL }
    : { recordId, targetId: SPONSORS_TARGET_ID, targetType: SPONSORS_TARGET_LABEL };
}

/**
 * POST /api/projects/[id]/categorize-entrants
 *
 * Reviews all prospects in the campaign database, analyzes which are Authors vs. Sponsors
 * (deterministic multi-signal scoring + batched AI verification for ambiguous prospects),
 * separates the campaign configuration into `Authors` and `Sponsors` categories, and
 * persists every prospect's updated category atomically in PostgreSQL.
 */
export async function POST(request: Request, { params }: RouteContext): Promise<Response> {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, {
    permission: 'campaign:write',
  });
  if (!access.ok) return access.response;

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Database recategorization requires PostgreSQL persistence.' },
      { status: 503 },
    );
  }

  const rawBody = await request.json().catch(() => ({}));
  const parsed = CategorizeEntrantsRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid categorization request payload.' },
      { status: 400 },
    );
  }

  const callerActor = access.authenticatedActor ?? access.actor;
  const modelGate = await enforceRequestedModelAccess({
    isGuest: access.isGuest,
    actor: callerActor,
  });
  if (!modelGate.ok) return modelGate.response;

  const project = await getCampaign(access.actor, campaignId);
  if (!project?.structured_brief) {
    return NextResponse.json({ error: 'Project or campaign brief not found.' }, { status: 404 });
  }

  const { mode, useAiRefinement, useAiForAll, overrides } = parsed.data;
  const allResearch = await listDbResearch(access.actor, campaignId);

  let updatedBrief = project.structured_brief;
  let targetsUpdated = false;
  let classifications: ProspectCategoryClassification[] = [];
  let assignments: ProspectCategoryAssignment[] = [];

  if (mode === 'override_prospects') {
    const entries = Object.entries(overrides ?? {});
    if (entries.length === 0) {
      return NextResponse.json(
        { error: 'Provide at least one prospect category override.' },
        { status: 400 },
      );
    }

    // Ensure Authors & Sponsors targets exist on the campaign if not yet separated
    if (!areTargetsSeparatedIntoAuthorsAndSponsors(updatedBrief)) {
      updatedBrief = buildAuthorsAndSponsorsBrief(updatedBrief);
      await updateCampaignConfiguration(access.actor, campaignId, {
        structuredBrief: updatedBrief,
        expectedRevision: project.configuration_revision ?? 1,
        requestId: request.headers.get('x-request-id') ?? randomUUID(),
      });
      targetsUpdated = true;
    }

    assignments = entries.map(([recordId, cat]) => assignmentForCategory(recordId, cat));
  } else {
    // Full database review: deterministic multi-signal scoring + batched AI verification
    let llmProvider = null;
    if (useAiRefinement && allResearch.length > 0) {
      try {
        llmProvider = resolveImportTriageProvider(modelGate.effectiveTier);
      } catch {
        llmProvider = null;
      }
    }

    const aiClassified = await classifyProspectsWithAiRefinement({
      entries: allResearch,
      llmProvider,
      refineAll: useAiForAll,
    });

    classifications = aiClassified.map((item) => {
      const forced = overrides?.[item.recordId];
      if (!forced) return item;
      const isAuthor = forced === 'authors';
      return {
        ...item,
        category: forced,
        targetId: isAuthor ? AUTHORS_TARGET_ID : SPONSORS_TARGET_ID,
        targetType: isAuthor ? AUTHORS_TARGET_LABEL : SPONSORS_TARGET_LABEL,
        confidence: 'high',
        reason: `Manually assigned to ${isAuthor ? AUTHORS_TARGET_LABEL : SPONSORS_TARGET_LABEL}`,
        needsUpdate: true,
        classifiedBy: 'manual',
      };
    });

    assignments = classifications.map((item) => ({
      recordId: item.recordId,
      targetId: item.targetId,
      targetType: item.targetType,
    }));

    // Separate campaign targets into `Authors` and `Sponsors` cleanly (creating next immutable version)
    if (!areTargetsSeparatedIntoAuthorsAndSponsors(updatedBrief)) {
      updatedBrief = buildAuthorsAndSponsorsBrief(updatedBrief);
      await updateCampaignConfiguration(access.actor, campaignId, {
        structuredBrief: updatedBrief,
        expectedRevision: project.configuration_revision ?? 1,
        requestId: request.headers.get('x-request-id') ?? randomUUID(),
      });
      targetsUpdated = true;

      // Preserve any existing team-edited category outreach templates under Authors & Sponsors keys
      try {
        const currentSettings = await getDbPersonalizationSettings(access.actor, campaignId);
        const remappedTemplates = remapCategoryTemplatesForAuthorsSponsors(currentSettings);
        await saveDbPersonalizationSettings(access.actor, campaignId, {
          category_templates: remappedTemplates,
        });
      } catch {
        // Non-fatal: pre-built templates still resolve cleanly for Authors and Sponsors
      }
    }
  }

  const { updatedCount, updatedPersonalizations } = await applyProspectCategoryAssignments(
    access.actor,
    campaignId,
    assignments,
  );

  // Re-read authoritative updated state for fresh analytics response
  const [freshResearch, freshDrafts] = await Promise.all([
    listDbResearch(access.actor, campaignId),
    listDbPersonalizations(access.actor, campaignId).catch(() => []),
  ]);

  const analytics = computeCampaignAnalytics({
    projectName: project.name,
    brief: updatedBrief,
    research: freshResearch,
    drafts: freshDrafts,
  });

  return NextResponse.json({
    success: true,
    targetsUpdated,
    updatedProspects: updatedCount,
    updatedPersonalizations,
    authorsCount: analytics.authorsVsSponsors.authors.found,
    sponsorsCount: analytics.authorsVsSponsors.sponsors.found,
    authorsEmailsSent: analytics.authorsVsSponsors.authors.emailsSent,
    sponsorsEmailsSent: analytics.authorsVsSponsors.sponsors.emailsSent,
    analytics,
    classifications:
      classifications.length > 0 ? classifications : analytics.authorsVsSponsors.classifications,
  });
}
