import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import { getDatabase, type MarcomDatabase } from '../client';
import type { ActorContext } from '../local-actor';
import { requestHash } from '../idempotency';
import {
  auditEvents,
  campaignBriefs,
  campaignConfigVersions,
  campaigns,
  idempotencyRecords,
  storedFiles,
} from '../schema';
import { STRUCTURED_BRIEF_VERSION, StructuredBriefSchema, type StructuredBrief } from '@/marcom/schemas/structured-brief';
import type { ProjectMemory } from '@/marcom/memory/types';
import { listAccessibleCampaignRows } from '@/auth/campaign-sharing';
import type { WorkspaceRole } from '../local-actor';

type CampaignRow = typeof campaigns.$inferSelect;
type ConfigurationRow = typeof campaignConfigVersions.$inferSelect;

export interface CreateCampaignInput {
  structuredBrief: StructuredBrief;
  originalBrief: string;
  sourceType: 'PASTE' | 'UPLOAD' | 'URL';
  sourceName: string;
  sourceFileId?: string;
  idempotencyKey: string;
  requestId?: string;
}

export interface UpdateCampaignConfigurationInput {
  structuredBrief: StructuredBrief;
  expectedRevision: number;
  requestId?: string;
}

export class CampaignNotFoundError extends Error {}
export class CampaignVersionConflictError extends Error {}
export class CampaignIdempotencyConflictError extends Error {}
export class CampaignCommandInProgressError extends Error {}
export class CampaignSourceFileError extends Error {}

function slugify(title: string, campaignId: string): string {
  const base = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'campaign';
  return `${base.slice(0, 91)}-${campaignId.slice(0, 8)}`;
}

function databaseStatusToMemory(status: string): ProjectMemory['status'] {
  if (status === 'ready' || status === 'researching') return 'READY_FOR_RESEARCH';
  if (status === 'active' || status === 'paused' || status === 'completed' || status === 'draft') {
    return status;
  }
  return 'draft';
}

function configurationValues(brief: StructuredBrief, sourceName: string) {
  return {
    objective: brief.project.primary_objective,
    primaryCta: brief.outreach.objectives[0] ?? '',
    successEvent: {
      schemaVersion: 1,
      successMetrics: brief.project.success_metrics,
    },
    targetCriteria: {
      schemaVersion: 1,
      targets: brief.targets,
    },
    exclusions: {
      schemaVersion: 1,
      constraints: brief.constraints,
      excludedKeywords: brief.research.search_settings?.excluded_keywords ?? [],
      excludedDomains: brief.research.search_settings?.excluded_domains ?? [],
    },
    sourcePreferences: {
      schemaVersion: 1,
      research: brief.research,
    },
    approvedFacts: {
      schemaVersion: 1,
      structuredBrief: brief,
      sourceName,
    },
    messagingGuidance: {
      schemaVersion: 1,
      personalization: brief.personalization,
      outreach: brief.outreach,
    },
    followupPolicy: { schemaVersion: 1 },
  };
}

function readStructuredBrief(config: ConfigurationRow | null): StructuredBrief | null {
  if (!config) return null;
  const candidate = config.approvedFacts.structuredBrief;
  const parsed = StructuredBriefSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

function toProjectMemory(campaign: CampaignRow, config: ConfigurationRow | null): ProjectMemory {
  let structuredBrief = readStructuredBrief(config);
  if (!structuredBrief) {
    try {
      const { JsonFileMemoryStore } = require('@/marcom/memory/store');
      const fileStore = new JsonFileMemoryStore();
      const match = fileStore.projects().find((p: any) => p.project_id === campaign.id || p.name?.toLowerCase() === campaign.title?.toLowerCase());
      if (match?.structured_brief) {
        structuredBrief = match.structured_brief;
      }
    } catch {}
  }
  if (!structuredBrief) {
    structuredBrief = {
      structured_brief_version: STRUCTURED_BRIEF_VERSION,
      project: {
        name: campaign.title,
        description: campaign.description || campaign.title,
        primary_objective: campaign.description || campaign.title,
        secondary_objectives: [],
        success_metrics: [],
      },
      targets: [
        {
          id: 'default',
          target_type: 'General',
          entity_kind: 'person',
          description: campaign.description || campaign.title,
          geography: [],
          qualification_criteria: [],
          exclusion_criteria: [],
          priority: 'primary',
        },
      ],
      research: {
        required_fields: ['name'],
        preferred_source_types: ['web'],
        evidence_requirements: [],
        verification_requirements: [],
        unknown_handling: 'skip',
      },
      personalization: {
        allowed: [],
        preferred_details: [],
        tone: ['professional'],
        avoid: [],
      },
      outreach: {
        channels: ['email', 'linkedin'],
        tone: ['professional'],
        objectives: [campaign.description || campaign.title],
        approval_required: true,
      },
      database: {
        fields: [{ name: 'name', required: true, purpose: 'Recipient name', expected_source: 'research' }],
      },
      human_review: {
        requirements: [],
        approval_points: ['outreach'],
      },
      constraints: [],
      conflicts: [],
      approximations: [],
      unknowns_requiring_confirmation: [],
    };
  }

  const sourceName = typeof config?.approvedFacts.sourceName === 'string'
    ? config.approvedFacts.sourceName
    : 'Stored campaign brief';

  return {
    project_id: campaign.id,
    name: campaign.title,
    aliases: [],
    summary: campaign.description ?? structuredBrief?.project?.description ?? '',
    status: databaseStatusToMemory(campaign.status),
    structured_brief: structuredBrief,
    target_definitions: (structuredBrief?.targets || []).map((target) => ({
      target_type: target.target_type,
      definition: target.description,
      aliases: [],
    })),
    notes: [`Original Brief Source: ${sourceName}`],
    configuration_revision: config?.version ?? campaign.rowVersion,
    configuration_updated_at: (config?.updatedAt ?? config?.createdAt ?? campaign.createdAt).toISOString(),
  };
}

export interface AccessibleCampaignItem {
  project: ProjectMemory;
  ownerWorkspaceId: string;
  role: WorkspaceRole;
  isShared: boolean;
  memberCount: number;
}

export async function listAccessibleCampaigns(
  actor: ActorContext,
  database: MarcomDatabase = getDatabase(),
): Promise<AccessibleCampaignItem[]> {
  const rows = await listAccessibleCampaignRows(actor, database);
  return rows.map((row) => ({
    project: toProjectMemory(row.campaign, row.config),
    ownerWorkspaceId: row.ownerWorkspaceId,
    role: row.role,
    isShared: row.isShared,
    memberCount: row.memberCount,
  }));
}

export async function listCampaigns(
  actor: ActorContext,
  database: MarcomDatabase = getDatabase(),
): Promise<ProjectMemory[]> {
  const rows = await database
    .select({ campaign: campaigns, config: campaignConfigVersions })
    .from(campaigns)
    .leftJoin(campaignConfigVersions, eq(campaignConfigVersions.id, campaigns.activeConfigVersionId))
    .where(and(eq(campaigns.workspaceId, actor.workspaceId), ne(campaigns.status, 'archived')))
    .orderBy(desc(campaigns.updatedAt));

  return rows.map(({ campaign, config }) => toProjectMemory(campaign, config));
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getCampaign(
  actor: ActorContext,
  campaignId: string,
  database: MarcomDatabase = getDatabase(),
): Promise<ProjectMemory | null> {
  if (!UUID_REGEX.test(campaignId)) return null;
  const [row] = await database
    .select({ campaign: campaigns, config: campaignConfigVersions })
    .from(campaigns)
    .leftJoin(campaignConfigVersions, eq(campaignConfigVersions.id, campaigns.activeConfigVersionId))
    .where(
      and(
        eq(campaigns.workspaceId, actor.workspaceId),
        eq(campaigns.id, campaignId),
        ne(campaigns.status, 'archived'),
      ),
    )
    .limit(1);

  return row ? toProjectMemory(row.campaign, row.config) : null;
}

export async function findLatestHistoricalBriefWhere(
  actor: ActorContext,
  campaignId: string,
  predicate: (brief: StructuredBrief) => boolean,
  database: MarcomDatabase = getDatabase(),
): Promise<StructuredBrief | null> {
  if (!UUID_REGEX.test(campaignId)) return null;
  const rows = await database
    .select({ config: campaignConfigVersions })
    .from(campaignConfigVersions)
    .innerJoin(campaigns, eq(campaigns.id, campaignConfigVersions.campaignId))
    .where(
      and(
        eq(campaigns.workspaceId, actor.workspaceId),
        eq(campaignConfigVersions.campaignId, campaignId),
      ),
    )
    .orderBy(desc(campaignConfigVersions.version));

  for (const { config } of rows) {
    const brief = readStructuredBrief(config);
    if (brief && predicate(brief)) {
      return brief;
    }
  }
  return null;
}

export async function createCampaign(
  actor: ActorContext,
  input: CreateCampaignInput,
  database: MarcomDatabase = getDatabase(),
): Promise<ProjectMemory> {
  const brief = StructuredBriefSchema.parse(input.structuredBrief);
  const title = brief.project.name?.trim();
  if (!title) throw new Error('Campaign name is required.');

  const operation = 'campaign.create';
  const actorKey = `membership:${actor.membershipId}`;
  const hash = requestHash({
    structuredBrief: brief,
    originalBrief: input.originalBrief,
    sourceType: input.sourceType,
    sourceName: input.sourceName,
    sourceFileId: input.sourceFileId,
  });

  return database.transaction(async (transaction) => {
    const idempotencyId = randomUUID();
    const [claimed] = await transaction
      .insert(idempotencyRecords)
      .values({
        id: idempotencyId,
        workspaceId: actor.workspaceId,
        actorKey,
        operation,
        idempotencyKey: input.idempotencyKey,
        requestHash: hash,
        status: 'processing',
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .onConflictDoNothing()
      .returning({ id: idempotencyRecords.id });

    if (!claimed) {
      const [existing] = await transaction
        .select()
        .from(idempotencyRecords)
        .where(
          and(
            eq(idempotencyRecords.workspaceId, actor.workspaceId),
            eq(idempotencyRecords.actorKey, actorKey),
            eq(idempotencyRecords.operation, operation),
            eq(idempotencyRecords.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (!existing || existing.requestHash !== hash) {
        throw new CampaignIdempotencyConflictError(
          'This idempotency key was already used with different campaign data.',
        );
      }
      if (existing.status === 'completed' && existing.resourceId) {
        const replay = await getCampaign(actor, existing.resourceId, transaction as MarcomDatabase);
        if (replay) return replay;
      }
      throw new CampaignCommandInProgressError('A matching campaign creation request is still processing.');
    }

    const campaignId = randomUUID();
    const briefId = randomUUID();
    const configurationId = randomUUID();
    const now = new Date();
    const configValues = configurationValues(brief, input.sourceName);

    let sourceFile: typeof storedFiles.$inferSelect | null = null;
    if (input.sourceType === 'UPLOAD') {
      if (!input.sourceFileId) {
        throw new CampaignSourceFileError('An uploaded campaign brief requires a stored source file.');
      }
      [sourceFile] = await transaction
        .select()
        .from(storedFiles)
        .where(
          and(
            eq(storedFiles.id, input.sourceFileId),
            eq(storedFiles.workspaceId, actor.workspaceId),
            eq(storedFiles.createdByMembershipId, actor.membershipId),
            eq(storedFiles.status, 'ready'),
            isNull(storedFiles.campaignId),
          ),
        )
        .limit(1);
      if (!sourceFile) {
        throw new CampaignSourceFileError('The uploaded source file is missing, unavailable or already attached.');
      }
    } else if (input.sourceFileId) {
      throw new CampaignSourceFileError('A source file can only be attached to an uploaded campaign brief.');
    }

    const [campaign] = await transaction
      .insert(campaigns)
      .values({
        id: campaignId,
        workspaceId: actor.workspaceId,
        ownerMembershipId: actor.membershipId,
        title,
        slug: slugify(title, campaignId),
        description: brief.project.description,
        status: 'ready',
        rowVersion: 1,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (sourceFile) {
      const [attached] = await transaction
        .update(storedFiles)
        .set({ campaignId })
        .where(
          and(
            eq(storedFiles.id, sourceFile.id),
            eq(storedFiles.workspaceId, actor.workspaceId),
            isNull(storedFiles.campaignId),
          ),
        )
        .returning({ id: storedFiles.id });
      if (!attached) {
        throw new CampaignSourceFileError('The uploaded source file could not be attached to this campaign.');
      }
    }

    await transaction.insert(campaignBriefs).values({
      id: briefId,
      campaignId,
      version: 1,
      inputMethod: input.sourceType === 'UPLOAD' ? 'upload' : 'paste',
      storedFileId: sourceFile?.id,
      sourceText: input.originalBrief,
      contentHash: createHash('sha256').update(input.originalBrief, 'utf8').digest('hex'),
      parserName: input.sourceType === 'UPLOAD' ? 'local-file-extractor' : 'campaign-intake',
      parserVersion: '1',
      createdByMembershipId: actor.membershipId,
      createdAt: now,
    });

    const [configuration] = await transaction
      .insert(campaignConfigVersions)
      .values({
        id: configurationId,
        campaignId,
        briefId,
        version: 1,
        status: 'approved',
        ...configValues,
        createdByMembershipId: actor.membershipId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await transaction
      .update(campaigns)
      .set({ activeConfigVersionId: configurationId })
      .where(eq(campaigns.id, campaignId));

    await transaction.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: actor.workspaceId,
      campaignId,
      actorType: 'membership',
      actorMembershipId: actor.membershipId,
      action: 'campaign.created',
      subjectType: 'campaign',
      subjectId: campaignId,
      safeDiff: { title, configurationVersion: 1 },
      requestId: input.requestId,
    });

    await transaction
      .update(idempotencyRecords)
      .set({
        status: 'completed',
        responseStatus: 201,
        responseBody: { campaignId },
        resourceType: 'campaign',
        resourceId: campaignId,
        updatedAt: now,
      })
      .where(eq(idempotencyRecords.id, idempotencyId));

    return toProjectMemory({ ...campaign, activeConfigVersionId: configurationId }, configuration);
  });
}

export async function updateCampaignConfiguration(
  actor: ActorContext,
  campaignId: string,
  input: UpdateCampaignConfigurationInput,
  database: MarcomDatabase = getDatabase(),
): Promise<ProjectMemory> {
  const brief = StructuredBriefSchema.parse(input.structuredBrief);
  const title = brief.project.name?.trim();
  if (!title) throw new Error('Campaign name is required.');

  return database.transaction(async (transaction) => {
    const [current] = await transaction
      .select({ campaign: campaigns, config: campaignConfigVersions })
      .from(campaigns)
      .leftJoin(campaignConfigVersions, eq(campaignConfigVersions.id, campaigns.activeConfigVersionId))
      .where(and(eq(campaigns.workspaceId, actor.workspaceId), eq(campaigns.id, campaignId)))
      .limit(1);

    if (!current || current.campaign.status === 'archived') {
      throw new CampaignNotFoundError('Campaign not found.');
    }
    const currentRevision = current.config?.version ?? current.campaign.rowVersion;
    if (currentRevision !== input.expectedRevision) {
      throw new CampaignVersionConflictError(
        'This campaign was changed in another window. Refresh and review the latest version before saving.',
      );
    }

    const configurationId = randomUUID();
    const nextVersion = currentRevision + 1;
    const now = new Date();
    const sourceName = typeof current.config?.approvedFacts.sourceName === 'string'
      ? current.config.approvedFacts.sourceName
      : 'Stored campaign brief';

    if (current.config) {
      await transaction
        .update(campaignConfigVersions)
        .set({ status: 'superseded', updatedAt: now })
        .where(eq(campaignConfigVersions.id, current.config.id));
    }

    const [configuration] = await transaction
      .insert(campaignConfigVersions)
      .values({
        id: configurationId,
        campaignId,
        briefId: current.config?.briefId,
        version: nextVersion,
        status: 'approved',
        ...configurationValues(brief, sourceName),
        createdByMembershipId: actor.membershipId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const [updatedCampaign] = await transaction
      .update(campaigns)
      .set({
        title,
        slug: slugify(title, campaignId),
        description: brief.project.description,
        status: 'ready',
        activeConfigVersionId: configurationId,
        rowVersion: nextVersion,
        updatedAt: now,
      })
      .where(
        and(
          eq(campaigns.workspaceId, actor.workspaceId),
          eq(campaigns.id, campaignId),
          eq(campaigns.rowVersion, current.campaign.rowVersion),
        ),
      )
      .returning();

    if (!updatedCampaign) {
      throw new CampaignVersionConflictError(
        'This campaign was changed in another window. Refresh and review the latest version before saving.',
      );
    }

    await transaction.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: actor.workspaceId,
      campaignId,
      actorType: 'membership',
      actorMembershipId: actor.membershipId,
      action: 'campaign.configuration.updated',
      subjectType: 'campaign_config_version',
      subjectId: configurationId,
      safeDiff: { previousVersion: currentRevision, configurationVersion: nextVersion },
      requestId: input.requestId,
    });

    return toProjectMemory(updatedCampaign, configuration);
  });
}

export async function archiveCampaign(
  actor: ActorContext,
  campaignId: string,
  database: MarcomDatabase = getDatabase(),
): Promise<boolean> {
  if (!UUID_REGEX.test(campaignId)) return false;
  return database.transaction(async (transaction) => {
    const now = new Date();
    const [archived] = await transaction
      .update(campaigns)
      .set({ status: 'archived', archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(campaigns.workspaceId, actor.workspaceId),
          eq(campaigns.id, campaignId),
          ne(campaigns.status, 'archived'),
        ),
      )
      .returning({ id: campaigns.id });

    if (!archived) return false;
    await transaction.insert(auditEvents).values({
      id: randomUUID(),
      workspaceId: actor.workspaceId,
      campaignId,
      actorType: 'membership',
      actorMembershipId: actor.membershipId,
      action: 'campaign.archived',
      subjectType: 'campaign',
      subjectId: campaignId,
      safeDiff: { status: 'archived' },
    });
    return true;
  });
}
