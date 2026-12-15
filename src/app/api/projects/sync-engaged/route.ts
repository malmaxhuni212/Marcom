import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeApiRequest } from '@/auth/access';
import { resolveCampaignActorAccess } from '@/auth/campaign-sharing';
import { hasRolePermission } from '@/auth/permissions';
import { isDatabaseConfigured } from '@/db/env';
import { listAccessibleCampaigns } from '@/db/repositories/campaign-repository';
import { listResearch, updateResearchReview } from '@/db/repositories/research-repository';
import {
  matchInboxRepliesAcrossProjects,
  parseReplyQueries,
  type ProjectResearchGroup,
} from '@/marcom/research/inbox-reply-matcher';
import { resolveLeadStatus } from '@/marcom/research/status';

const PreviewPayloadSchema = z.object({
  mode: z.literal('preview'),
  rawText: z.string().max(40_000).optional(),
  queries: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
});

const ApplyPayloadSchema = z.object({
  mode: z.literal('apply'),
  matches: z
    .array(
      z.object({
        projectId: z.string().trim().min(1).max(100),
        recordId: z.string().trim().min(1).max(200),
        matchedQuery: z.string().trim().max(300).optional(),
      }),
    )
    .min(1)
    .max(200),
});

const SyncEngagedRequestSchema = z.discriminatedUnion('mode', [
  PreviewPayloadSchema,
  ApplyPayloadSchema,
]);

export async function POST(request: Request) {
  const access = await authorizeApiRequest(request, { permission: 'campaign:write' });
  if (!access.ok) return access.response;

  if (access.isGuest) {
    return NextResponse.json(
      { error: 'Sign in with an editor account to match inbox replies across projects.' },
      { status: 403 },
    );
  }

  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: 'PostgreSQL database is not configured.' },
      { status: 503 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = SyncEngagedRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid inbox reply sync payload.', issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const payload = parsed.data;

  try {
    if (payload.mode === 'preview') {
      const queries =
        payload.queries && payload.queries.length > 0
          ? payload.queries
          : parseReplyQueries(payload.rawText ?? '');

      if (queries.length === 0) {
        return NextResponse.json(
          { error: 'Paste at least one replied sender name, email, or organisation.' },
          { status: 400 },
        );
      }

      if (queries.length > 200) {
        return NextResponse.json(
          { error: 'Maximum 200 reply lines per scan.' },
          { status: 400 },
        );
      }

      const accessible = await listAccessibleCampaigns(access.actor);
      const editableCampaigns = accessible.filter((item) =>
        hasRolePermission(item.role, 'campaign:write'),
      );

      const groups: ProjectResearchGroup[] = [];
      const scannedProjects: Array<{ projectId: string; projectName: string; leadCount: number }> =
        [];

      await Promise.all(
        editableCampaigns.map(async (item) => {
          const projectId = item.project.project_id;
          const resolved = await resolveCampaignActorAccess(access.actor, projectId);
          if (!resolved || !hasRolePermission(resolved.role, 'campaign:write')) return;
          const entries = await listResearch(resolved.actor, projectId);
          const projectName =
            item.project.structured_brief?.project.name ||
            item.project.name ||
            resolved.campaignTitle;
          groups.push({ projectId, projectName, entries });
          scannedProjects.push({ projectId, projectName, leadCount: entries.length });
        }),
      );

      groups.sort((a, b) => a.projectName.localeCompare(b.projectName));
      scannedProjects.sort((a, b) => a.projectName.localeCompare(b.projectName));

      const summary = matchInboxRepliesAcrossProjects(queries, groups);

      return NextResponse.json({
        success: true,
        ...summary,
        scannedProjects,
      });
    }

    // Apply mode: group requested updates by projectId and verify write permission on each project
    const byProject = new Map<string, Array<{ recordId: string; matchedQuery?: string }>>();
    for (const item of payload.matches) {
      const list = byProject.get(item.projectId) ?? [];
      if (!list.some((existing) => existing.recordId === item.recordId)) {
        list.push({ recordId: item.recordId, matchedQuery: item.matchedQuery });
      }
      byProject.set(item.projectId, list);
    }

    let updatedCount = 0;
    let skippedQualifiedCount = 0;
    let alreadyEngagedCount = 0;
    const perProject: Array<{ projectId: string; projectName: string; updatedCount: number }> = [];

    for (const [projectId, targets] of byProject.entries()) {
      const resolved = await resolveCampaignActorAccess(access.actor, projectId);
      if (!resolved || !hasRolePermission(resolved.role, 'campaign:write')) {
        return NextResponse.json(
          { error: `You do not have permission to update leads in project ${projectId}.` },
          { status: 403 },
        );
      }

      const entries = await listResearch(resolved.actor, projectId);
      const entryById = new Map(entries.map((entry) => [entry.record.record_id, entry]));

      let projectUpdated = 0;
      for (const target of targets) {
        const entry = entryById.get(target.recordId);
        if (!entry) continue;

        const currentStatus = resolveLeadStatus(entry);
        if (currentStatus === 'qualified') {
          skippedQualifiedCount += 1;
          continue;
        }
        if (currentStatus === 'engaged') {
          alreadyEngagedCount += 1;
          continue;
        }

        const existingNote = entry.review?.note?.trim() || '';
        const replyTag = target.matchedQuery
          ? `Replied in outreach inbox (${target.matchedQuery})`
          : 'Replied in outreach inbox';
        const nextNote = existingNote
          ? existingNote.includes('Replied in outreach inbox')
            ? existingNote
            : `${existingNote} · ${replyTag}`
          : replyTag;

        const updated = await updateResearchReview(
          resolved.actor,
          projectId,
          target.recordId,
          'shortlisted',
          nextNote,
          'engaged',
          'engaged',
        );
        if (updated) {
          updatedCount += 1;
          projectUpdated += 1;
        }
      }

      if (projectUpdated > 0) {
        perProject.push({
          projectId,
          projectName: resolved.campaignTitle,
          updatedCount: projectUpdated,
        });
      }
    }

    return NextResponse.json({
      success: true,
      updatedCount,
      skippedQualifiedCount,
      alreadyEngagedCount,
      perProject,
    });
  } catch (error) {
    console.error('[api/projects/sync-engaged] failed:', error);
    return NextResponse.json(
      { error: 'Unable to match or update inbox replies right now.' },
      { status: 500 },
    );
  }
}
