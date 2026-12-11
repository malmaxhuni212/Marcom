import { randomUUID } from 'node:crypto';
import { runResearchAgent } from '@/marcom/agents/research/agent';
import { discoverProspectSeeds } from '@/marcom/agents/research/discovery';
import {
  resolveImportTriageProvider,
  resolveResearchProviders,
} from '@/marcom/ai/provider-factory';
import { resolveUserAiEntitlement } from '@/marcom/ai/tier';
import { createServerMemoryStore } from '@/marcom/memory/server-store';
import type { ProspectSeed } from '@/marcom/schemas/research-record';
import {
  findDuplicate,
  listResearch,
  saveResearch,
} from '@/db/repositories/research-repository';
import { getPersonalizationSettings as getDbPersonalizationSettings } from '@/db/repositories/personalization-repository';
import {
  claimResearchJob,
  countPendingWaterfallItems,
  failOrRetryResearchJob,
  finishResearchJob,
  heartbeatResearchJob,
  listPendingWaterfallItems,
  recordResearchCandidateFailure,
  ResearchJobLeaseLostError,
  updateWaterfallJobItem,
  yieldResearchJobChunk,
  type ClaimedResearchJob,
} from '@/db/repositories/research-job-repository';
import {
  MICRO_BATCH_PROSPECT_LIMIT,
  MICRO_BATCH_TIME_BUDGET_MS,
  RESEARCH_JOB_HEARTBEAT_MS,
} from './job-policy';
import {
  IMPORT_WATERFALL_JOB_TYPE,
  type ResearchJobProgress,
} from './job-contract';
import {
  analyzeImportedLeadBatch,
  runSelectiveDeepResearch,
  runTargetedEmailLookup,
} from './import-waterfall';
import { fitScoreToRating10 } from './rating-scale';
import {
  PermanentResearchError,
  safeResearchLog,
  toSafeResearchFailure,
} from './safe-error';

export type ResearchJobRunResult =
  | { status: 'not_claimed' }
  | { status: 'continue' }
  | { status: 'completed' | 'completed_with_errors' | 'cancelled' }
  | { status: 'retry_scheduled' | 'failed'; errorCode: string };

async function cancelledAtCheckpoint(
  claimed: ClaimedResearchJob,
  patch: Partial<ResearchJobProgress>,
): Promise<boolean> {
  const state = await heartbeatResearchJob(claimed.jobId, claimed.leaseOwner, patch);
  if (!state.cancelRequested) return false;
  await finishResearchJob(claimed, patch.failed ?? claimed.progress.failed, 'Research was cancelled.');
  return true;
}

export async function runQueuedResearchJob(jobId: string): Promise<ResearchJobRunResult> {
  const leaseOwner = `research-worker:${randomUUID()}`;
  const claimed = await claimResearchJob(jobId, leaseOwner);
  if (!claimed) return { status: 'not_claimed' };

  if (claimed.jobType === IMPORT_WATERFALL_JOB_TYPE && claimed.importPayload) {
    return runImportWaterfallJobSlice(claimed);
  }

  let heartbeatFailure: unknown = null;
  let heartbeatInFlight = false;
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight || heartbeatFailure) return;
    heartbeatInFlight = true;
    heartbeatResearchJob(claimed.jobId, claimed.leaseOwner)
      .catch((error) => {
        heartbeatFailure = error;
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, RESEARCH_JOB_HEARTBEAT_MS);

  let failed = claimed.progress.failed;
  let discovered = claimed.progress.discovered;
  let completed = claimed.progress.completed;
  let duplicatesSkipped = claimed.progress.duplicatesSkipped;
  let pendingSeeds: ProspectSeed[] = [...(claimed.progress.pendingSeeds ?? [])];
  let iteration = claimed.progress.iteration ?? 0;
  let consecutiveEmptyDiscoveries = claimed.progress.consecutiveEmpty ?? 0;
  let processedInThisSlice = 0;

  const sliceStartedAt = Date.now();
  const deadline = sliceStartedAt + 13 * 60_000;
  const maximumCandidateFailures = Math.max(3, claimed.payload.requestedCount * 2);

  const buildProgressState = (message: string): ResearchJobProgress => ({
    requested: claimed.payload.requestedCount,
    discovered,
    completed,
    duplicatesSkipped,
    failed,
    message,
    searchProvider: claimed.progress.searchProvider,
    pendingSeeds,
    iteration,
    consecutiveEmpty: consecutiveEmptyDiscoveries,
  });

  const checkpoint = async (message: string): Promise<boolean> => {
    if (heartbeatFailure) throw heartbeatFailure;
    if (Date.now() >= deadline) {
      throw new Error('The bounded research execution window was reached.');
    }
    return cancelledAtCheckpoint(claimed, buildProgressState(message));
  };

  try {
    const store = await createServerMemoryStore(claimed.actor, false);
    const project = store.projects().find((candidate) => candidate.project_id === claimed.campaignId);
    if (!project?.structured_brief) {
      throw new PermanentResearchError(
        'RESEARCH_CAMPAIGN_UNAVAILABLE',
        'The campaign or its approved brief is no longer available.',
      );
    }
    const target = project.structured_brief.targets.find(
      (candidate) => candidate.id === claimed.payload.targetId,
    );
    if (!target) {
      throw new PermanentResearchError(
        'RESEARCH_TARGET_UNAVAILABLE',
        'The selected target is no longer present in the approved campaign configuration.',
      );
    }

    const entitlementActor = claimed.payload.requestedByUserId
      ? { ...claimed.actor, userId: claimed.payload.requestedByUserId }
      : claimed.actor;
    const entitlement = await resolveUserAiEntitlement({
      isGuest: false,
      actor: entitlementActor,
    });
    const aiTier = entitlement.tier;
    const { llmProvider, searchProvider } = resolveResearchProviders(aiTier, {
      onWait: (seconds) => {
        void heartbeatResearchJob(
          claimed.jobId,
          claimed.leaseOwner,
          buildProgressState(
            `Waiting ${seconds}s for AI rate-limit window (${completed} of ${claimed.payload.requestedCount} saved)…`,
          ),
        ).catch((error) => {
          heartbeatFailure = error;
        });
      },
    });
    claimed.progress.searchProvider = searchProvider.key;

    if (
      await checkpoint(
        completed > 0
          ? `Resuming batch (${completed} of ${claimed.payload.requestedCount} saved)…`
          : 'Preparing the approved research plan…',
      )
    ) {
      return { status: 'cancelled' };
    }

    while (completed < claimed.payload.requestedCount) {
      if (failed >= maximumCandidateFailures) {
        const message = `Research stopped after ${failed} candidate failures. Saved ${completed} of ${claimed.payload.requestedCount} prospects.`;
        const status = await finishResearchJob(claimed, failed, message);
        return { status };
      }

      const sliceElapsedMs = Date.now() - sliceStartedAt;
      if (
        processedInThisSlice >= MICRO_BATCH_PROSPECT_LIMIT
        || (processedInThisSlice > 0 && sliceElapsedMs >= MICRO_BATCH_TIME_BUDGET_MS)
      ) {
        const yieldStatus = await yieldResearchJobChunk(
          claimed,
          buildProgressState(
            `Saved ${completed} of ${claimed.payload.requestedCount} prospects — continuing next batch…`,
          ),
        );
        return { status: yieldStatus };
      }

      if (pendingSeeds.length === 0) {
        const remainingToFind = claimed.payload.requestedCount - completed;
        if (
          await checkpoint(
            completed > 0
              ? `Saved ${completed} of ${claimed.payload.requestedCount} — searching for ${remainingToFind} more…`
              : `Searching for up to ${remainingToFind} prospect candidates…`,
          )
        ) {
          return { status: 'cancelled' };
        }
        const existing = await listResearch(claimed.actor, claimed.campaignId);
        const discovery = await discoverProspectSeeds({
          brief: project.structured_brief,
          target,
          desiredCount: remainingToFind,
          searchProvider,
          llmProvider,
          existingNames: existing.flatMap((entry) => [entry.seed.name, entry.record.identity.name ?? '']),
          existingUrls: existing.flatMap((entry) => [entry.seed.website ?? '', entry.record.websites?.[0]?.url ?? '']),
          existingEntries: existing,
          iteration,
        });
        iteration += 1;

        discovered += discovery.seeds.length;
        duplicatesSkipped += discovery.duplicateCount;
        if (!discovery.seeds.length) {
          consecutiveEmptyDiscoveries += 1;
          if (consecutiveEmptyDiscoveries >= 3) {
            const message = `Search exhausted. Saved ${completed} of ${claimed.payload.requestedCount} prospects.`;
            const status = await finishResearchJob(claimed, failed, message);
            return { status };
          }
          if (Date.now() - sliceStartedAt >= MICRO_BATCH_TIME_BUDGET_MS) {
            const yieldStatus = await yieldResearchJobChunk(
              claimed,
              buildProgressState(
                `Expanding search pass ${iteration + 1} (${completed} of ${claimed.payload.requestedCount} saved)…`,
              ),
            );
            return { status: yieldStatus };
          }
          continue;
        }
        consecutiveEmptyDiscoveries = 0;
        pendingSeeds = [...discovery.seeds];

        if (
          await checkpoint(
            `Discovered ${pendingSeeds.length} candidates (${completed} of ${claimed.payload.requestedCount} saved)…`,
          )
        ) {
          return { status: 'cancelled' };
        }
      }

      const seed = pendingSeeds.shift()!;
      if (
        await checkpoint(
          completed > 0
            ? `[${completed}/${claimed.payload.requestedCount} saved] Checking ${seed.name}…`
            : `Checking ${seed.name}…`,
        )
      ) {
        return { status: 'cancelled' };
      }

      const currentEntries = await listResearch(claimed.actor, claimed.campaignId);
      if (findDuplicate(currentEntries, seed)) {
        duplicatesSkipped += 1;
        continue;
      }

      const personalizationSettings = await getDbPersonalizationSettings(claimed.actor, claimed.campaignId).catch(
        () => null,
      );

      try {
        const entry = await runResearchAgent({
          projectId: claimed.campaignId,
          brief: project.structured_brief,
          targetId: claimed.payload.targetId,
          seed,
          store,
          searchProvider,
          llmProvider,
          existingEntries: currentEntries,
          personalizationSettings,
          onProgress: ({ message }) => {
            const formatted = completed > 0
              ? `[${completed}/${claimed.payload.requestedCount} saved] ${message}`
              : message;
            void heartbeatResearchJob(
              claimed.jobId,
              claimed.leaseOwner,
              buildProgressState(formatted),
            ).catch((error) => {
              heartbeatFailure = error;
            });
          },
        });
        entry.batch_id = claimed.payload.batchId;
        entry.batch_number = claimed.payload.batchNumber;
        const saved = await saveResearch(claimed.actor, claimed.campaignId, claimed.researchRunId, entry);
        if (!saved) {
          return { status: 'cancelled' };
        }
        completed += 1;
        processedInThisSlice += 1;

        const resolvedName = entry.record.identity.name ?? seed.name;
        if (
          await checkpoint(
            `Saved ${completed} of ${claimed.payload.requestedCount} prospects (${resolvedName}).`,
          )
        ) {
          return { status: 'cancelled' };
        }
      } catch (error) {
        if (error instanceof ResearchJobLeaseLostError) {
          throw error;
        }
        safeResearchLog('research.candidate.failed', error);
        await recordResearchCandidateFailure(claimed, seed, toSafeResearchFailure(error));
        failed += 1;
        processedInThisSlice += 1;
      }
    }

    const message = `Saved ${completed} of ${claimed.payload.requestedCount} requested prospects.`;
    const status = await finishResearchJob(claimed, failed, message);
    return { status };
  } catch (error) {
    if (error instanceof ResearchJobLeaseLostError) {
      safeResearchLog('research.job.lease_lost', error);
      return { status: 'not_claimed' };
    }
    const failure = toSafeResearchFailure(error);
    safeResearchLog('research.job.failed', error);
    const status = await failOrRetryResearchJob(claimed, failure, failed + 1);
    return status === 'cancelled' || status === 'completed_with_errors'
      ? { status }
      : { status, errorCode: failure.code };
  } finally {
    clearInterval(heartbeatTimer);
  }
}

const IMPORT_TRIAGE_SLICE_LIMIT = 20;
const EMAIL_LOOKUP_SLICE_LIMIT = 6;
const DEEP_RESEARCH_SLICE_LIMIT = 3;

async function runImportWaterfallJobSlice(claimed: ClaimedResearchJob): Promise<ResearchJobRunResult> {
  const wf = claimed.importPayload!;
  let heartbeatFailure: unknown = null;
  let heartbeatInFlight = false;
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight || heartbeatFailure) return;
    heartbeatInFlight = true;
    heartbeatResearchJob(claimed.jobId, claimed.leaseOwner)
      .catch((error) => {
        heartbeatFailure = error;
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, RESEARCH_JOB_HEARTBEAT_MS);

  let completed = claimed.progress.completed;
  let failed = claimed.progress.failed;
  const duplicatesSkipped = claimed.progress.duplicatesSkipped;
  const sliceStartedAt = Date.now();
  const deadline = sliceStartedAt + 13 * 60_000;

  const buildState = (message: string): ResearchJobProgress => ({
    requested: wf.requestedCount,
    discovered: wf.requestedCount,
    completed,
    duplicatesSkipped,
    failed,
    message,
    searchProvider: claimed.progress.searchProvider,
  });

  const checkpoint = async (message: string): Promise<boolean> => {
    if (heartbeatFailure) throw heartbeatFailure;
    if (Date.now() >= deadline) {
      throw new Error('The bounded import execution window was reached.');
    }
    return cancelledAtCheckpoint(claimed, buildState(message));
  };

  try {
    const store = await createServerMemoryStore(claimed.actor, false);
    const project = store.projects().find((candidate) => candidate.project_id === claimed.campaignId);
    if (!project?.structured_brief) {
      throw new PermanentResearchError(
        'RESEARCH_CAMPAIGN_UNAVAILABLE',
        'The campaign or its approved brief is no longer available.',
      );
    }
    const target =
      project.structured_brief.targets.find((candidate) => candidate.id === wf.targetId) ??
      project.structured_brief.targets[0];
    if (!target) {
      throw new PermanentResearchError(
        'RESEARCH_TARGET_UNAVAILABLE',
        'The selected target is no longer present in the approved campaign configuration.',
      );
    }

    const entitlementActor = wf.requestedByUserId
      ? { ...claimed.actor, userId: wf.requestedByUserId }
      : claimed.actor;
    const entitlement = await resolveUserAiEntitlement({
      isGuest: false,
      actor: entitlementActor,
    });
    const aiTier = entitlement.tier;
    const triageProvider = resolveImportTriageProvider(aiTier, {
      onWait: (seconds) => {
        void heartbeatResearchJob(
          claimed.jobId,
          claimed.leaseOwner,
          buildState(`Waiting ${seconds}s for AI rate limit (${completed} of ${wf.requestedCount} processed)…`),
        ).catch((error) => {
          heartbeatFailure = error;
        });
      },
    });
    const personalizationSettings = await getDbPersonalizationSettings(
      claimed.actor,
      claimed.campaignId,
    ).catch(() => null);

    const pendingItems = await listPendingWaterfallItems(claimed.jobId, IMPORT_TRIAGE_SLICE_LIMIT);
    if (!pendingItems.length) {
      const doneMsg =
        wf.mode === 'find_emails'
          ? `Stage 3 email lookup complete (${completed} of ${wf.requestedCount} processed).`
          : wf.mode === 'deep_research'
            ? `Stage 4 deep research complete (${completed} of ${wf.requestedCount} processed).`
            : `Imported and analyzed ${completed} of ${wf.requestedCount} lead(s).`;
      const status = await finishResearchJob(claimed, failed, doneMsg);
      return { status };
    }

    const triageItems = pendingItems.filter((item) => item.stage === 'triage' && item.lead);
    const emailItems = pendingItems.filter((item) => item.stage === 'email_lookup' && item.recordId);
    const deepItems = pendingItems.filter((item) => item.stage === 'deep_research' && item.recordId);

    // Priority 1: Stage 1 + Stage 2 (Free direct website fetch + Cheap batched fit analysis)
    if (triageItems.length > 0) {
      if (
        await checkpoint(
          `Stage 1–2: Analyzing ${completed + 1}–${Math.min(wf.requestedCount, completed + triageItems.length)} of ${wf.requestedCount} imported lead(s)…`,
        )
      ) {
        return { status: 'cancelled' };
      }

      const existingEntries = await listResearch(claimed.actor, claimed.campaignId);
      const analyzed = await analyzeImportedLeadBatch({
        projectId: claimed.campaignId,
        brief: project.structured_brief,
        target,
        leads: triageItems.map((item) => item.lead!),
        triageProvider,
        existingEntries,
        personalizationSettings,
        batchId: wf.batchId,
        batchNumber: wf.batchNumber,
        onStageProgress: (msg) => {
          void heartbeatResearchJob(
            claimed.jobId,
            claimed.leaseOwner,
            buildState(`[${completed}/${wf.requestedCount}] ${msg}`),
          ).catch((error) => {
            heartbeatFailure = error;
          });
        },
      });

      for (let idx = 0; idx < triageItems.length; idx++) {
        const item = triageItems[idx]!;
        const result = analyzed[idx];
        if (!result) continue;

        const saved = await saveResearch(
          claimed.actor,
          claimed.campaignId,
          claimed.researchRunId,
          result.entry,
          undefined,
          { sourceMethod: 'csv', incrementJobCompleted: false },
        );
        if (!saved) return { status: 'cancelled' };

        const emailMinRating = Math.max(7, fitScoreToRating10(wf.autoEmailMinFit, 7));
        const deepMinRating = Math.max(7, fitScoreToRating10(wf.autoDeepResearchMinFit, 7));
        const queueEmailLookup =
          wf.autoFindEmails && !result.hasEmail && result.fitRating10 >= emailMinRating;
        const queueDeepResearch =
          !queueEmailLookup &&
          entitlement.canUsePaidModels &&
          wf.autoDeepResearch &&
          result.needsDeeperResearch &&
          result.fitRating10 >= deepMinRating;

        if (queueEmailLookup) {
          await updateWaterfallJobItem(item.id, {
            status: 'pending',
            nextStage: 'email_lookup',
            recordId: result.entry.record.record_id,
            result: {
              fitScore: result.fitScore,
              hasEmail: result.hasEmail,
              needsDeeperResearch: result.needsDeeperResearch,
            },
          });
        } else if (queueDeepResearch) {
          await updateWaterfallJobItem(item.id, {
            status: 'pending',
            nextStage: 'deep_research',
            recordId: result.entry.record.record_id,
            result: {
              fitScore: result.fitScore,
              hasEmail: result.hasEmail,
              needsDeeperResearch: result.needsDeeperResearch,
            },
          });
        } else {
          await updateWaterfallJobItem(item.id, {
            status: 'completed',
            result: {
              recordId: result.entry.record.record_id,
              fitScore: result.fitScore,
              hasEmail: result.hasEmail,
            },
          });
          completed += 1;
        }
      }
    } else if (emailItems.length > 0) {
      // Priority 2: Stage 3 (Lightweight targeted email & contact lookup)
      const { searchProvider } = resolveResearchProviders(aiTier);
      const batch = emailItems.slice(0, EMAIL_LOOKUP_SLICE_LIMIT);
      const currentEntries = await listResearch(claimed.actor, claimed.campaignId);
      const entryById = new Map(currentEntries.map((e) => [e.record.record_id, e]));

      for (const item of batch) {
        if (Date.now() - sliceStartedAt >= MICRO_BATCH_TIME_BUDGET_MS) break;
        const existing = item.recordId ? entryById.get(item.recordId) : undefined;
        if (!existing) {
          await updateWaterfallJobItem(item.id, { status: 'skipped' });
          completed += 1;
          continue;
        }

        const leadName = existing.record.identity.name ?? existing.seed.name;
        if (
          await checkpoint(
            `Stage 3: Finding email for ${leadName} (${completed} of ${wf.requestedCount} done)…`,
          )
        ) {
          return { status: 'cancelled' };
        }

        try {
          const itemTarget =
            project.structured_brief.targets.find((t) => t.id === existing.record.brief_target_id) ??
            target;
          const lookup = await runTargetedEmailLookup({
            entry: existing,
            target: itemTarget,
            searchProvider,
            triageProvider,
          });
          if (lookup.addedContacts > 0) {
            const saved = await saveResearch(
              claimed.actor,
              claimed.campaignId,
              claimed.researchRunId,
              lookup.entry,
              undefined,
              { sourceMethod: 'csv', incrementJobCompleted: false },
            );
            if (!saved) return { status: 'cancelled' };
          }

          const shouldDeepResearch =
            wf.mode === 'import_waterfall' &&
            entitlement.canUsePaidModels &&
            wf.autoDeepResearch &&
            lookup.entry.record.unknowns.some((u) => u.field === 'additional_research') &&
            fitScoreToRating10(lookup.entry.record.fit.score) >= Math.max(7, fitScoreToRating10(wf.autoDeepResearchMinFit, 7));

          if (shouldDeepResearch) {
            await updateWaterfallJobItem(item.id, {
              status: 'pending',
              nextStage: 'deep_research',
              recordId: existing.record.record_id,
              result: { foundEmail: lookup.foundEmail, addedContacts: lookup.addedContacts },
            });
          } else {
            await updateWaterfallJobItem(item.id, {
              status: 'completed',
              result: { foundEmail: lookup.foundEmail, addedContacts: lookup.addedContacts },
            });
            completed += 1;
          }
        } catch (error) {
          if (error instanceof ResearchJobLeaseLostError) throw error;
          safeResearchLog('import.stage3_email_lookup.failed', error);
          const failure = toSafeResearchFailure(error);
          await updateWaterfallJobItem(item.id, {
            status: 'failed',
            errorCategory: failure.code,
            errorDetail: failure.message,
          });
          failed += 1;
        }
      }
    } else if (deepItems.length > 0) {
      // Priority 3: Stage 4 (Selective deep research — strictly requires admin-approved paid model access)
      if (!entitlement.canUsePaidModels) {
        for (const item of deepItems) {
          await updateWaterfallJobItem(item.id, {
            status: 'failed',
            errorCategory: 'PAID_MODEL_FORBIDDEN',
            errorDetail: 'Deep research requires paid model access approved by an admin.',
          });
          failed += 1;
        }
      } else {
        const { llmProvider, searchProvider } = resolveResearchProviders(aiTier);
        const batch = deepItems.slice(0, DEEP_RESEARCH_SLICE_LIMIT);
        const currentEntries = await listResearch(claimed.actor, claimed.campaignId);
        const entryById = new Map(currentEntries.map((e) => [e.record.record_id, e]));

        for (const item of batch) {
          if (Date.now() - sliceStartedAt >= MICRO_BATCH_TIME_BUDGET_MS) break;
          const existing = item.recordId ? entryById.get(item.recordId) : undefined;
          if (!existing) {
            await updateWaterfallJobItem(item.id, { status: 'skipped' });
            completed += 1;
            continue;
          }

          const leadName = existing.record.identity.name ?? existing.seed.name;
          if (
            await checkpoint(
              `Stage 4: Deep researching ${leadName} (${completed} of ${wf.requestedCount} done)…`,
            )
          ) {
            return { status: 'cancelled' };
          }

          try {
            const enriched = await runSelectiveDeepResearch({
              projectId: claimed.campaignId,
              brief: project.structured_brief,
              entry: existing,
              store,
              searchProvider,
              llmProvider,
              existingEntries: currentEntries,
              personalizationSettings,
              onProgress: (msg) => {
                void heartbeatResearchJob(
                  claimed.jobId,
                  claimed.leaseOwner,
                  buildState(`Stage 4 [${completed}/${wf.requestedCount}]: ${msg}`),
                ).catch((error) => {
                  heartbeatFailure = error;
                });
              },
            });
            const saved = await saveResearch(
              claimed.actor,
              claimed.campaignId,
              claimed.researchRunId,
              enriched,
              undefined,
              { sourceMethod: 'provider', incrementJobCompleted: false },
            );
            if (!saved) return { status: 'cancelled' };

            await updateWaterfallJobItem(item.id, {
              status: 'completed',
              result: { recordId: enriched.record.record_id, fitScore: enriched.record.fit.score },
            });
            completed += 1;
          } catch (error) {
            if (error instanceof ResearchJobLeaseLostError) throw error;
            safeResearchLog('import.stage4_deep_research.failed', error);
            const failure = toSafeResearchFailure(error);
            await updateWaterfallJobItem(item.id, {
              status: 'failed',
              errorCategory: failure.code,
              errorDetail: failure.message,
            });
            failed += 1;
          }
        }
      }
    }

    const remainingCount = await countPendingWaterfallItems(claimed.jobId);
    if (remainingCount > 0) {
      const yieldStatus = await yieldResearchJobChunk(
        claimed,
        buildState(
          `Processed ${completed} of ${wf.requestedCount} lead(s) (${remainingCount} remaining) — continuing next chunk…`,
        ),
      );
      return { status: yieldStatus };
    }

    const finalMessage =
      wf.mode === 'find_emails'
        ? `Stage 3 email lookup complete (${completed} of ${wf.requestedCount} lead(s) checked).`
        : wf.mode === 'deep_research'
          ? `Stage 4 deep research complete (${completed} of ${wf.requestedCount} lead(s) enriched).`
          : `Import & analysis complete: ${completed} of ${wf.requestedCount} lead(s) ready in Prospects.`;
    const status = await finishResearchJob(claimed, failed, finalMessage);
    return { status };
  } catch (error) {
    if (error instanceof ResearchJobLeaseLostError) {
      safeResearchLog('research.import_waterfall.lease_lost', error);
      return { status: 'not_claimed' };
    }
    const failure = toSafeResearchFailure(error);
    safeResearchLog('research.import_waterfall.failed', error);
    const status = await failOrRetryResearchJob(claimed, failure, failed + 1);
    return status === 'cancelled' || status === 'completed_with_errors'
      ? { status }
      : { status, errorCode: failure.code };
  } finally {
    clearInterval(heartbeatTimer);
  }
}
