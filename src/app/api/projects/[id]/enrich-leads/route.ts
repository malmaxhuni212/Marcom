import { randomUUID } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeCampaignRequest } from '@/auth/access';
import { isDatabaseConfigured } from '@/db/env';
import {
  enqueueImportWaterfallRun,
  getNextBatchInfo,
  listResearch,
  ResearchJobIdempotencyConflictError,
} from '@/db/repositories/research-repository';
import { markResearchJobDispatchFailed } from '@/db/repositories/research-job-repository';
import { enforceRequestedModelAccess } from '@/marcom/ai/tier';
import { entryNeedsEmailLookup } from '@/marcom/research/import-waterfall';
import { runQueuedResearchJob } from '@/marcom/research/job-runner';
import { safeResearchLog } from '@/marcom/research/safe-error';
import { dispatchNetlifyResearchWorker } from '@/marcom/research/worker-dispatch';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

const EnrichLeadsRequestSchema = z.object({
  mode: z.enum(['find_emails', 'deep_research']),
  record_ids: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
  force: z.boolean().optional().default(false),
  model: z.string().trim().min(1).max(120).optional(),
  aiTier: z.enum(['free', 'paid']).optional(),
});

async function runLocalWorkerLoop(jobId: string): Promise<void> {
  try {
    while ((await runQueuedResearchJob(jobId)).status === 'continue') {
      // Process chained chunks sequentially in local dev/server runtime.
    }
  } catch (error) {
    safeResearchLog('research.enrich_local_worker.crashed', error);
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

/**
 * POST /api/projects/[id]/enrich-leads
 * On-demand Stage 3 (Find Missing Emails) or Stage 4 (Selective Deep Research) for selected leads.
 */
export async function POST(request: Request, { params }: RouteContext) {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, { permission: 'research:write' });
  if (!access.ok) return access.response;

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'Batch lead enrichment requires PostgreSQL persistence.' },
      { status: 503 },
    );
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = EnrichLeadsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Provide a valid enrichment mode (find_emails or deep_research) and 1–200 record_ids.' },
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

  const { mode, record_ids: requestedIds, force } = parsed.data;
  if (mode === 'deep_research' && !modelGate.entitlement.canUsePaidModels) {
    return NextResponse.json(
      {
        error: 'Deep research requires paid model access approved by an admin.',
        code: 'paid_model_forbidden',
      },
      { status: 403 },
    );
  }
  const existing = await listResearch(access.actor, campaignId);
  const byId = new Map(existing.map((entry) => [entry.record.record_id, entry]));

  const uniqueIds = [...new Set(requestedIds)];
  const matchedEntries = uniqueIds
    .map((id) => byId.get(id))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

  if (!matchedEntries.length) {
    return NextResponse.json({ error: 'None of the selected leads were found in this project.' }, { status: 404 });
  }

  const targetEntries =
    mode === 'find_emails' && !force
      ? matchedEntries.filter((entry) => entryNeedsEmailLookup(entry))
      : matchedEntries;

  const skippedCount = matchedEntries.length - targetEntries.length;
  if (!targetEntries.length) {
    return NextResponse.json(
      { error: 'All selected leads already have an email address.' },
      { status: 409 },
    );
  }

  const stage = mode === 'find_emails' ? ('email_lookup' as const) : ('deep_research' as const);
  const targetId = targetEntries[0]!.record.brief_target_id || 'target-1';
  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim() || `enrich:${mode}:${randomUUID()}`;

  let queued;
  try {
    const batch = await getNextBatchInfo(access.actor, campaignId);
    queued = await enqueueImportWaterfallRun(access.actor, campaignId, batch, {
      mode,
      targetId,
      idempotencyKey,
      items: targetEntries.map((entry) => ({ stage, recordId: entry.record.record_id })),
      searchProvider: modelGate.effectiveTier === 'paid' ? 'perplexity' : 'exa',
      requestedByUserId: callerActor.userId,
    });
  } catch (error) {
    if (error instanceof ResearchJobIdempotencyConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    safeResearchLog('research.enrich_enqueue.failed', error);
    return NextResponse.json(
      { error: 'Lead enrichment could not be queued. Please try again.' },
      { status: 503 },
    );
  }

  try {
    await dispatchWaterfallJob(request, queued.jobId);
  } catch (error) {
    safeResearchLog('research.enrich_dispatch.failed', error);
    await markResearchJobDispatchFailed(access.actor, campaignId, queued.jobId).catch(() => {});
    return NextResponse.json(
      { error: 'The background enrichment worker could not be started. Please try again.' },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      success: true,
      taskId: queued.jobId,
      queuedCount: targetEntries.length,
      skippedCount,
      job: {
        id: queued.jobId,
        type: 'research.import_waterfall.v1',
        status: 'queued',
        statusUrl: `/api/projects/${campaignId}/batch-research?taskId=${queued.jobId}`,
      },
      message:
        mode === 'find_emails'
          ? `Queued Stage 3 email lookup for ${targetEntries.length} lead(s)${skippedCount > 0 ? ` (${skippedCount} already had emails)` : ''}.`
          : `Queued Stage 4 deep research for ${targetEntries.length} lead(s).`,
    },
    { status: 202 },
  );
}
