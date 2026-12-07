import { randomUUID } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { authorizeCampaignRequest } from '@/auth/access';
import {
  enqueueResearchRun,
  findDuplicate,
  getNextBatchInfo,
  ResearchJobIdempotencyConflictError,
} from '@/db/repositories/research-repository';
import {
  getResearchJobStatus,
  markResearchJobDispatchFailed,
  reconcileStaleResearchJob,
  requestResearchJobCancellation,
} from '@/db/repositories/research-job-repository';
import { runQueuedResearchJob } from '@/marcom/research/job-runner';
import { safeResearchLog } from '@/marcom/research/safe-error';
import { dispatchNetlifyResearchWorker } from '@/marcom/research/worker-dispatch';
import { readSearchConfiguration } from '@/marcom/search/registry';
import { resolveResearchProviders } from '@/marcom/ai/provider-factory';
import { enforceRequestedModelAccess } from '@/marcom/ai/tier';
import { isDatabaseConfigured } from '@/db/env';
import { JsonFileMemoryStore } from '@/marcom/memory/store';
import {
  getNextBatchInfo as getFileNextBatch,
  listResearch as listFileResearch,
  saveResearch as saveFileResearch,
} from '@/marcom/memory/research-store';
import { discoverProspectSeeds } from '@/marcom/agents/research/discovery';
import { runResearchAgent } from '@/marcom/agents/research/agent';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

interface LocalBatchTask {
  total: number;
  discovered: number;
  completed: number;
  duplicatesSkipped: number;
  failed: number;
  status: 'queued' | 'running' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';
  message: string;
  searchProvider: string;
  researchRunId: string;
  cancelled?: boolean;
}

const localTasks = ((globalThis as unknown as { __marcomLocalBatchTasks?: Map<string, LocalBatchTask> })
  .__marcomLocalBatchTasks ??= new Map<string, LocalBatchTask>());

async function runLocalWorkerLoop(jobId: string): Promise<void> {
  try {
    while ((await runQueuedResearchJob(jobId)).status === 'continue') {
      // Process chained micro-batches sequentially in local dev/server runtime.
    }
  } catch (error) {
    safeResearchLog('research.local_worker.crashed', error);
  }
}

async function dispatchResearchJob(request: Request, jobId: string): Promise<void> {
  if (process.env.NETLIFY === 'true') {
    await dispatchNetlifyResearchWorker(jobId, request.url);
    return;
  }

  after(async () => {
    await runLocalWorkerLoop(jobId);
  });
}

export async function POST(request: Request, { params }: RouteContext) {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, { permission: 'research:write' });
  if (!access.ok) return access.response;
  const body = await request.json().catch(() => ({}));
  const count = Number(body.count);
  const targetId = typeof body.target_id === 'string' ? body.target_id.trim() : '';
  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim() ?? '';

  const requestedModel = typeof body.model === 'string' ? body.model : undefined;
  const requestedTier = body.aiTier === 'paid' || body.aiTier === 'free' ? body.aiTier : undefined;
  const modelGate = await enforceRequestedModelAccess({
    isGuest: access.isGuest,
    actor: access.authenticatedActor ?? access.actor,
    requestedModel,
    requestedTier,
  });
  if (!modelGate.ok) {
    return modelGate.response;
  }
  const aiTier = modelGate.effectiveTier;
  const hasPaidPerplexity =
    aiTier === 'paid' && Boolean(process.env.PERPLEXITY_API_KEY?.trim());

  let searchConfig: ReturnType<typeof readSearchConfiguration> | undefined;
  let searchProviderLabel = 'perplexity';
  let maximumResults = 20;

  if (hasPaidPerplexity) {
    const rawMax = Number(process.env.SEARCH_MAX_RESULTS);
    maximumResults = Number.isFinite(rawMax) ? Math.min(50, Math.max(1, Math.floor(rawMax))) : 25;
  } else {
    try {
      searchConfig = readSearchConfiguration();
      searchProviderLabel = searchConfig.SEARCH_PROVIDER;
      maximumResults = Math.min(50, searchConfig.SEARCH_MAX_RESULTS);
    } catch (error) {
      safeResearchLog('research.configuration.invalid', error);
      return NextResponse.json(
        { error: 'Research providers are not configured correctly.' },
        { status: 500 },
      );
    }
  }
  if (!Number.isInteger(count) || count < 1 || count > maximumResults) {
    return NextResponse.json(
      { error: `count must be an integer between 1 and ${maximumResults}.` },
      { status: 400 },
    );
  }
  if (!targetId) {
    return NextResponse.json({ error: 'target_id is required.' }, { status: 400 });
  }
  if (!idempotencyKey) {
    return NextResponse.json({ error: 'Idempotency-Key header is required.' }, { status: 400 });
  }

  if (!isDatabaseConfigured()) {
    const taskId = randomUUID();
    const batchInfo = getFileNextBatch(campaignId);
    const task: LocalBatchTask = {
      total: count,
      discovered: 0,
      completed: 0,
      duplicatesSkipped: 0,
      failed: 0,
      status: 'queued',
      message: `Starting research for up to ${count} prospects...`,
      searchProvider: searchProviderLabel,
      researchRunId: taskId,
    };
    localTasks.set(taskId, task);

    after(async () => {
      try {
        task.status = 'running';
        const store = new JsonFileMemoryStore();
        const project = store.projects().find((p) => p.project_id === campaignId);
        if (!project?.structured_brief) {
          task.status = 'failed';
          task.message = 'Project brief not found.';
          return;
        }
        const target =
          project.structured_brief.targets.find((t) => t.id === targetId) ??
          project.structured_brief.targets[0];
        if (!target) {
          task.status = 'failed';
          task.message = 'Research target not found.';
          return;
        }

        const { llmProvider, searchProvider } = resolveResearchProviders(aiTier, {
          searchConfig,
          onWait: (seconds) => {
            if (!task.cancelled) {
              task.message = `Waiting ${seconds}s for AI rate-limit window (${task.completed} of ${count} saved)…`;
            }
          },
        });

        let consecutiveEmpty = 0;
        let iteration = 0;
        while (task.completed < count && !task.cancelled) {
          const remaining = count - task.completed;
          task.message = `Searching for ${remaining} more prospect candidate(s)...`;
          const existing = listFileResearch(campaignId);
          const discovery = await discoverProspectSeeds({
            brief: project.structured_brief,
            target,
            desiredCount: remaining,
            searchProvider,
            llmProvider,
            existingNames: existing.flatMap((e) => [e.seed.name, e.record.identity.name ?? '']),
            existingUrls: existing.flatMap((e) => [e.seed.website ?? '', e.record.websites?.[0]?.url ?? '']),
            existingEntries: existing,
            iteration,
          });
          iteration++;

          task.discovered += discovery.seeds.length;
          task.duplicatesSkipped += discovery.duplicateCount;

          if (!discovery.seeds.length) {
            consecutiveEmpty++;
            if (consecutiveEmpty >= 3) {
              task.status = task.completed > 0 ? 'completed' : 'completed_with_errors';
              task.message = `Search exhausted. Saved ${task.completed} of ${count} prospects.`;
              return;
            }
            continue;
          }
          consecutiveEmpty = 0;

          for (const seed of discovery.seeds) {
            if (task.completed >= count || task.cancelled) break;
            task.message = `Researching candidate: ${seed.name}...`;
            const currentEntries = listFileResearch(campaignId);
            if (findDuplicate(currentEntries, seed)) {
              task.duplicatesSkipped++;
              continue;
            }

            try {
              const entry = await runResearchAgent({
                projectId: campaignId,
                brief: project.structured_brief,
                targetId: target.id,
                seed,
                store,
                searchProvider,
                llmProvider,
                existingEntries: currentEntries,
              });
              if (task.cancelled) break;
              saveFileResearch(campaignId, {
                ...entry,
                batch_id: batchInfo.batch_id,
                batch_number: batchInfo.batch_number,
              });
              task.completed++;
              task.message = `Saved ${task.completed} of ${count} prospects (${entry.record.identity.name ?? seed.name}).`;
            } catch (agentError) {
              task.failed++;
              console.error('Candidate research error:', agentError);
            }
          }
        }

        if (task.cancelled) {
          task.status = 'cancelled';
          task.message = task.completed > 0
            ? `Research stopped. Saved ${task.completed} of ${count} prospects.`
            : 'Research was cancelled.';
        } else {
          task.status =
            task.failed > 0 && task.completed === 0
              ? 'failed'
              : task.failed > 0
              ? 'completed_with_errors'
              : 'completed';
          task.message = `Research complete. Saved ${task.completed} of ${count} prospects.`;
        }
      } catch (err) {
        console.error('Local batch research failure:', err);
        task.status = 'failed';
        task.message = err instanceof Error ? err.message : 'Research failed';
      }
    });

    return NextResponse.json(
      {
        success: true,
        taskId,
        job: {
          id: taskId,
          type: 'research.run.v1',
          status: 'queued',
          statusUrl: `/api/projects/${campaignId}/batch-research?taskId=${taskId}`,
        },
        message: `Queued bounded research for up to ${count} prospects.`,
      },
      { status: 202 },
    );
  }

  let queued;
  try {
    const batch = await getNextBatchInfo(access.actor, campaignId);
    queued = await enqueueResearchRun(
      access.actor,
      campaignId,
      batch,
      count,
      targetId,
      idempotencyKey,
      searchProviderLabel,
    );
  } catch (error) {
    if (error instanceof ResearchJobIdempotencyConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    safeResearchLog('research.enqueue_or_dispatch.failed', error);
    return NextResponse.json(
      { error: 'Research could not be queued. Please try again.' },
      { status: 503 },
    );
  }

  try {
    await dispatchResearchJob(request, queued.jobId);
  } catch (error) {
    safeResearchLog('research.dispatch.failed', error);
    await markResearchJobDispatchFailed(access.actor, campaignId, queued.jobId).catch((persistenceError) => {
      safeResearchLog('research.dispatch_failure_persistence.failed', persistenceError);
    });
    return NextResponse.json(
      { error: 'The research worker could not be started. Please try again.' },
      { status: 503 },
    );
  }

  return NextResponse.json({
    success: true,
    taskId: queued.jobId,
    job: {
      id: queued.jobId,
      type: 'research.run.v1',
      status: 'queued',
      statusUrl: `/api/projects/${campaignId}/batch-research?taskId=${queued.jobId}`,
    },
    message: queued.created
      ? `Queued bounded research for up to ${count} prospects.`
      : 'The existing research request was returned safely.',
  }, { status: 202 });
}

export async function GET(request: Request, { params }: RouteContext) {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId);
  if (!access.ok) return access.response;
  const taskId = new URL(request.url).searchParams.get('taskId');
  if (!taskId) {
    return NextResponse.json({ error: 'taskId required' }, { status: 400 });
  }

  if (!isDatabaseConfigured()) {
    const task = localTasks.get(taskId);
    return task
      ? NextResponse.json(task)
      : NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  try {
    const recovery = await reconcileStaleResearchJob(access.actor, campaignId, taskId);
    if (recovery.needsDispatch) {
      if (process.env.NETLIFY === 'true') {
        after(async () => {
          await dispatchNetlifyResearchWorker(taskId, request.url).catch((error) => {
            safeResearchLog('research.poll_recovery_dispatch.failed', error);
          });
        });
      } else {
        after(async () => {
          await runLocalWorkerLoop(taskId);
        });
      }
    }

    const task = await getResearchJobStatus(access.actor, campaignId, taskId);
    return task
      ? NextResponse.json(task)
      : NextResponse.json({ error: 'Task not found' }, { status: 404 });
  } catch (error) {
    safeResearchLog('research.status.failed', error);
    return NextResponse.json({ error: 'Research status is temporarily unavailable.' }, { status: 503 });
  }
}

export async function DELETE(request: Request, { params }: RouteContext) {
  const { id: campaignId } = await params;
  const access = await authorizeCampaignRequest(request, campaignId, { permission: 'research:write' });
  if (!access.ok) return access.response;
  const taskId = new URL(request.url).searchParams.get('taskId');
  if (!taskId) {
    return NextResponse.json({ error: 'taskId required' }, { status: 400 });
  }

  if (!isDatabaseConfigured()) {
    const task = localTasks.get(taskId);
    if (task) {
      task.cancelled = true;
      task.status = 'cancelled';
      task.message = task.completed > 0
        ? `Research stopped. Saved ${task.completed} of ${task.total} prospects.`
        : 'Research was cancelled.';
      return NextResponse.json({ success: true, status: 'cancelled', message: task.message });
    }
    return NextResponse.json({ error: 'Task not found' }, { status: 404 });
  }

  try {
    const found = await requestResearchJobCancellation(access.actor, campaignId, taskId);
    if (!found) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }
    const status = await getResearchJobStatus(access.actor, campaignId, taskId);
    return NextResponse.json({
      success: true,
      status: status?.status ?? 'cancelled',
      message: status?.message ?? 'Research was cancelled.',
    });
  } catch (error) {
    safeResearchLog('research.cancel.failed', error);
    return NextResponse.json({ error: 'Cancellation could not be recorded.' }, { status: 503 });
  }
}
