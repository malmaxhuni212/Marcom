import { randomUUID } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import { isDatabaseConfigured } from '@/db/env';
import {
  enqueueImportWaterfallRun,
  findDuplicate,
  getNextBatchInfo,
  listResearch,
  ResearchJobIdempotencyConflictError,
} from '@/db/repositories/research-repository';
import { markResearchJobDispatchFailed } from '@/db/repositories/research-job-repository';
import { enforceRequestedModelAccess } from '@/marcom/ai/tier';
import {
  ImportedLeadInputSchema,
  MAX_IMPORT_LEADS,
  type ImportedLeadInput,
} from '@/marcom/research/csv-import';
import { fitScoreToRating10 } from '@/marcom/research/rating-scale';
import { runQueuedResearchJob } from '@/marcom/research/job-runner';
import { safeResearchLog } from '@/marcom/research/safe-error';
import { dispatchNetlifyResearchWorker } from '@/marcom/research/worker-dispatch';
import { canonicalUrl } from '@/marcom/agents/research/qa';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

const ImportLeadsRequestSchema = z.object({
  target_id: z.string().trim().min(1).max(100),
  leads: z.array(ImportedLeadInputSchema).min(1).max(MAX_IMPORT_LEADS),
  skip_duplicates: z.boolean().optional().default(true),
  auto_find_emails: z.boolean().optional().default(false),
  auto_email_min_fit: z.number().int().min(7).max(100).optional().default(7),
  auto_deep_research: z.boolean().optional().default(false),
  auto_deep_research_min_fit: z.number().int().min(7).max(100).optional().default(7),
  model: z.string().trim().min(1).max(120).optional(),
  aiTier: z.enum(['free', 'paid']).optional(),
});

async function runLocalWorkerLoop(jobId: string): Promise<void> {
  try {
    while ((await runQueuedResearchJob(jobId)).status === 'continue') {
      // Process chained chunks sequentially in local dev/server runtime.
    }
  } catch (error) {
    safeResearchLog('research.import_local_worker.crashed', error);
  }
}

async function dispatchWaterfallJob(request: Request, jobId: string): Promise<void> {
  if (process.env.NETLIFY === 'true') {
    await dispatchNetlifyResearchWorker(jobId, request.url);
    return;
  }
  after(async () => {
    await runLocalWorkerLoop(jobId);
  });
}

function isLeadDuplicate(
  lead: ImportedLeadInput,
  existingEntries: Awaited<ReturnType<typeof listResearch>>,
  existingEmailSet: Set<string>,
  existingUrlSet: Set<string>,
): boolean {
  if (lead.email && existingEmailSet.has(lead.email.trim().toLowerCase())) {
    return true;
  }
  if (lead.website && existingUrlSet.has(canonicalUrl(lead.website))) {
    return true;
  }
  if (lead.linkedin && existingUrlSet.has(canonicalUrl(lead.linkedin))) {
    return true;
  }
  return Boolean(
    findDuplicate(existingEntries, {
      name: lead.name,
      website: lead.website,
      linkedin: lead.linkedin,
    }),
  );
}

/**
 * POST /api/projects/[id]/import-leads
 * Queues up to 200 pre-existing leads through the 4-Stage Waterfall:
 * - Stage 1 ($0): Direct website fetch for supplied links + email/social scraping
 * - Stage 2 (Low cost): Batched fit analysis & gap flagging (10 leads/call)
 * - Stage 3 (Optional, default OFF): Lightweight missing email lookup for leads >= auto_email_min_fit
 * - Stage 4 (Optional, default OFF): Full Perplexity deep research for thin leads >= auto_deep_research_min_fit
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, { permission: 'research:write' });
  if (!access.ok) return access.response;

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Bulk lead import requires PostgreSQL persistence.' },
      { status: 503 },
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = ImportLeadsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `Invalid lead import payload. Provide a target_id and between 1 and ${MAX_IMPORT_LEADS} leads.`,
        details: parsed.error.issues.slice(0, 5),
      },
      { status: 400 },
    );
  }

  const callerActor = access.authenticatedActor ?? access.actor;
  const modelGate = await enforceRequestedModelAccess({
    isGuest: access.isGuest,
    actor: callerActor,
    requestedModel: parsed.data.model,
    requestedTier: parsed.data.aiTier,
  });
  if (!modelGate.ok) return modelGate.response;

  const {
    target_id: targetId,
    leads,
    skip_duplicates: skipDuplicates,
    auto_find_emails: autoFindEmails,
    auto_email_min_fit: autoEmailMinFit,
    auto_deep_research: autoDeepResearch,
    auto_deep_research_min_fit: autoDeepResearchMinFit,
  } = parsed.data;

  if (autoDeepResearch && !modelGate.entitlement.canUsePaidModels) {
    return NextResponse.json(
      {
        error: 'Stage 4 deep research requires paid model access approved by an admin.',
        code: 'paid_model_forbidden',
      },
      { status: 403 },
    );
  }

  const existingEntries = await listResearch(access.actor, campaignId);
  const existingEmailSet = new Set<string>();
  const existingUrlSet = new Set<string>();
  for (const entry of existingEntries) {
    for (const c of entry.record.public_contact) {
      if (c.kind === 'email') existingEmailSet.add(c.value.trim().toLowerCase());
    }
    for (const kc of entry.record.key_contacts ?? []) {
      if (kc.email) existingEmailSet.add(kc.email.trim().toLowerCase());
    }
    for (const w of entry.record.websites) {
      existingUrlSet.add(canonicalUrl(w.url));
    }
    for (const s of entry.record.social_profiles) {
      existingUrlSet.add(canonicalUrl(s.profile_url));
    }
    if (entry.seed.website) existingUrlSet.add(canonicalUrl(entry.seed.website));
    if (entry.seed.linkedin) existingUrlSet.add(canonicalUrl(entry.seed.linkedin));
  }

  const leadsToQueue: ImportedLeadInput[] = [];
  let duplicatesSkipped = 0;

  for (const lead of leads) {
    if (skipDuplicates && isLeadDuplicate(lead, existingEntries, existingEmailSet, existingUrlSet)) {
      duplicatesSkipped += 1;
      continue;
    }
    leadsToQueue.push(lead);
  }

  if (leadsToQueue.length === 0) {
    return NextResponse.json(
      {
        error: `All ${leads.length} lead(s) already exist in this project. Uncheck "Skip duplicates" if you want to re-analyze them.`,
        duplicatesSkipped,
      },
      { status: 409 },
    );
  }

  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim() || `import:${randomUUID()}`;

  let queued;
  try {
    const batch = await getNextBatchInfo(access.actor, campaignId);
    queued = await enqueueImportWaterfallRun(access.actor, campaignId, batch, {
      mode: 'import_waterfall',
      targetId,
      idempotencyKey,
      items: leadsToQueue.map((lead) => ({ stage: 'triage', lead })),
      autoFindEmails,
      autoEmailMinFit: Math.max(7, fitScoreToRating10(autoEmailMinFit, 7)),
      autoDeepResearch: modelGate.entitlement.canUsePaidModels ? autoDeepResearch : false,
      autoDeepResearchMinFit: Math.max(7, fitScoreToRating10(autoDeepResearchMinFit, 7)),
      duplicatesSkipped,
      searchProvider: 'csv_import',
      requestedByUserId: callerActor.userId,
    });
  } catch (error) {
    if (error instanceof ResearchJobIdempotencyConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    safeResearchLog('research.import_enqueue.failed', error);
    return NextResponse.json(
      { error: 'Lead import could not be queued. Please try again.' },
      { status: 503 },
    );
  }

  try {
    await dispatchWaterfallJob(request, queued.jobId);
  } catch (error) {
    safeResearchLog('research.import_dispatch.failed', error);
    await markResearchJobDispatchFailed(access.actor, campaignId, queued.jobId).catch(() => {});
    return NextResponse.json(
      { error: 'The background import worker could not be started. Please try again.' },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      success: true,
      taskId: queued.jobId,
      acceptedCount: leadsToQueue.length,
      duplicatesSkipped,
      job: {
        id: queued.jobId,
        type: 'research.import_waterfall.v1',
        status: 'queued',
        statusUrl: `/api/projects/${campaignId}/batch-research?taskId=${queued.jobId}`,
      },
      message: `Queued ${leadsToQueue.length} lead(s) for Stage 1–2 import & fit analysis${duplicatesSkipped > 0 ? ` (${duplicatesSkipped} duplicate(s) skipped)` : ''}.`,
    },
    { status: 202 },
  );
}
