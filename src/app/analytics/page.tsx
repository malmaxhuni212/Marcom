'use client';

import { useMemo, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import AppShell, { PageFrame, ProjectGate } from '@/components/workspace/AppShell';
import MatchInboxRepliesDialog from '@/components/workspace/MatchInboxRepliesDialog';
import { useWorkspace } from '@/components/workspace/WorkspaceContext';
import {
  btnPrimary,
  btnSecondary,
  card,
  Eyebrow,
  Icon,
  inputClass,
  inset,
  Pill,
  serif,
} from '@/components/workspace/ui';
import { plural } from '@/components/workspace/format';
import {
  computeCampaignAnalytics,
  isEmailSentStatus,
  type CategoryMetrics,
  type MayaCategoryKey,
  type ProspectCategoryClassification,
} from '@/marcom/research/author-sponsor-classifier';
import { LEAD_STATUS_CONFIG, resolveLeadStatus } from '@/marcom/research/status';
import type { ResearchEntry } from '@/marcom/schemas/research-record';

type AuditFilter =
  | 'all'
  | 'authors'
  | 'sponsors'
  | 'publishing_organisations'
  | 'sent'
  | 'engaged'
  | 'qualified'
  | 'to_review'
  | 'rejected'
  | 'needs_sync';

interface CategorizeApiResponse {
  success?: boolean;
  error?: string;
  targetsUpdated?: boolean;
  updatedProspects?: number;
  updatedPersonalizations?: number;
  authorsCount?: number;
  sponsorsCount?: number;
  publishingOrganisationsCount?: number;
  authorsEmailsSent?: number;
  sponsorsEmailsSent?: number;
  publishingOrganisationsEmailsSent?: number;
}

function pctOf(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.round((part / total) * 100);
}

function StatusDistributionBar({
  total,
  sentOnly,
  engaged,
  qualified,
  toReview,
  moreResearch,
  rejected,
}: {
  total: number;
  sentOnly: number;
  engaged: number;
  qualified: number;
  toReview: number;
  moreResearch: number;
  rejected: number;
}) {
  const segments = [
    { key: 'qualified', label: 'Qualified', count: qualified, color: '#5BD69A' },
    { key: 'engaged', label: 'Engaged', count: engaged, color: '#5ED3DF' },
    { key: 'sent', label: 'Sent', count: sentOnly, color: '#9BE6EE' },
    { key: 'to_review', label: 'To review', count: toReview, color: '#F2C36B' },
    { key: 'more_research', label: 'Needs deeper research', count: moreResearch, color: '#F2A46B' },
    { key: 'rejected', label: 'Rejected', count: rejected, color: '#F28B82' },
  ].filter((s) => s.count > 0);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-[#1F232B]">
        {total > 0 &&
          segments.map((seg) => (
            <div
              key={seg.key}
              style={{ width: `${(seg.count / total) * 100}%`, backgroundColor: seg.color }}
              className="h-full transition-all"
              title={`${seg.label}: ${seg.count} (${pctOf(seg.count, total)}%)`}
            />
          ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[#A7ADB8]">
        {segments.map((seg) => (
          <span key={seg.key} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: seg.color }}
            />
            <span>
              {seg.label}: <strong className="text-[#F1F2F4]">{seg.count}</strong> (
              {pctOf(seg.count, total)}%)
            </span>
          </span>
        ))}
        {total === 0 && <span>No leads in this project yet.</span>}
      </div>
    </div>
  );
}

function CategorySplitCard({
  metrics,
  totalCampaignFound,
  accentColor,
  badgeBg,
  badgeFg,
  badgeLabel,
}: {
  metrics: CategoryMetrics;
  totalCampaignFound: number;
  accentColor: string;
  badgeBg: string;
  badgeFg: string;
  badgeLabel: string;
}) {
  const sharePct = pctOf(metrics.found, totalCampaignFound);
  const toReviewUnsent = metrics.toReview + metrics.personalized;
  const waitingTotal = toReviewUnsent + metrics.moreResearch;

  return (
    <div className={`${inset} flex flex-col gap-4 p-5`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <h3 className="m-0 text-lg font-semibold text-[#F1F2F4]">{metrics.label}</h3>
            <Pill bg={badgeBg} fg={badgeFg}>
              {badgeLabel}
            </Pill>
          </div>
          <p className="m-0 text-xs text-[#8A909C]">{metrics.description}</p>
        </div>
        <span className="text-xs font-medium text-[#A7ADB8]">{sharePct}% of project</span>
      </div>

      {/* Hero metrics: Found vs. Emails Sent with MARCOM */}
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-0.5 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-3">
          <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#8A909C]">
            Found
          </span>
          <span className="text-[28px] font-semibold leading-tight text-[#F1F2F4]">
            {metrics.found}
          </span>
          <span className="text-[11.5px] text-[#8A909C]">
            {metrics.withEmail} with email · {metrics.verified} verified
          </span>
        </div>

        <div className="flex flex-col gap-0.5 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-3">
          <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#8A909C]">
            Sent (MARCOM)
          </span>
          <span className="text-[28px] font-semibold leading-tight" style={{ color: accentColor }}>
            {metrics.emailsSent}
          </span>
          <span className="text-[11.5px] text-[#8A909C]">
            {metrics.sendRatePct}% of {metrics.label.toLowerCase()} emailed
          </span>
        </div>
      </div>

      {/* Exact breakdown of where every single lead in this category sits */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div className="flex min-w-0 flex-col rounded-xl border border-[#235360]/60 bg-[#12313A]/40 px-3 py-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-[#9BE6EE]">
            Sent
          </span>
          <span className="text-lg font-semibold text-[#F1F2F4]">{metrics.sentOnly}</span>
        </div>
        <div className="flex min-w-0 flex-col rounded-xl border border-[#235D67]/60 bg-[#13383F]/40 px-3 py-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-[#5ED3DF]">
            Engaged
          </span>
          <span className="text-lg font-semibold text-[#F1F2F4]">{metrics.engaged}</span>
        </div>
        <div className="flex min-w-0 flex-col rounded-xl border border-[#1A5A3B]/60 bg-[#0F3523]/40 px-3 py-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-[#5BD69A]">
            Qualified
          </span>
          <span className="text-lg font-semibold text-[#F1F2F4]">{metrics.qualified}</span>
        </div>
        <div className="flex min-w-0 flex-col rounded-xl border border-[#57461F]/60 bg-[#3A2F17]/40 px-3 py-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-[#F2C36B]">
            To Review
          </span>
          <span className="text-lg font-semibold text-[#F1F2F4]">{waitingTotal}</span>
        </div>
        <div className="flex min-w-0 flex-col rounded-xl border border-[#4D2420]/60 bg-[#2A1715]/50 px-3 py-2">
          <span className="truncate text-[10px] font-semibold uppercase tracking-wide text-[#F7B1AA]">
            Rejected
          </span>
          <span className="text-lg font-semibold text-[#F1F2F4]">{metrics.rejected}</span>
        </div>
      </div>

      {/* Visual distribution across all statuses */}
      <StatusDistributionBar
        total={metrics.found}
        sentOnly={metrics.sentOnly}
        engaged={metrics.engaged}
        qualified={metrics.qualified}
        toReview={toReviewUnsent}
        moreResearch={metrics.moreResearch}
        rejected={metrics.rejected}
      />
    </div>
  );
}

function AnalyticsContent() {
  const { bundle } = useWorkspace();
  if (!bundle) return null;
  return <AnalyticsBody key={bundle.projectId} />;
}

const DYNAMIC_CATEGORY_PALETTE = [
  { accent: '#5ED3DF', bg: '#12313A', fg: '#9BE6EE' },
  { accent: '#5BD69A', bg: '#0F3523', fg: '#8EE6B6' },
  { accent: '#B1A6FF', bg: '#211E3A', fg: '#CFC8FF' },
  { accent: '#F2C36B', bg: '#3A2F17', fg: '#F7D58E' },
  { accent: '#F28B82', bg: '#2A1715', fg: '#F7B1AA' },
] as const;

function entityBadgeLabel(entityKind: CategoryMetrics['entityKind']): string {
  if (entityKind === 'person') return 'People';
  if (entityKind === 'organisation') return 'Organisations';
  return 'Mixed';
}

function AnalyticsBody() {
  const { bundle, activeProject, reload, capabilities, isGuest } = useWorkspace();
  const [syncing, setSyncing] = useState(false);
  const [reanalyzingAll, setReanalyzingAll] = useState(false);
  const [overridingId, setOverridingId] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [showInboxSyncDialog, setShowInboxSyncDialog] = useState(false);
  const [showAuditTable, setShowAuditTable] = useState(false);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
  const [genericAuditFilter, setGenericAuditFilter] = useState<string>('all');
  const [auditSearch, setAuditSearch] = useState('');
  const [visibleRows, setVisibleRows] = useState(30);

  const projectId = bundle?.projectId ?? '';

  const analytics = useMemo(() => {
    if (!bundle) return null;
    const { project, research, drafts } = bundle;
    const brief = project.structured_brief;
    const title = brief?.project.name || project.name || activeProject?.name || 'Active campaign';
    return computeCampaignAnalytics({
      projectName: title,
      brief,
      research,
      drafts,
    });
  }, [bundle, activeProject?.name]);

  const entryById = useMemo(() => {
    const map = new Map<string, ResearchEntry>();
    for (const entry of bundle?.research ?? []) {
      map.set(entry.record.record_id, entry);
    }
    return map;
  }, [bundle?.research]);

  const filteredClassifications = useMemo(() => {
    if (!analytics) return [];
    const q = auditSearch.trim().toLowerCase();
    return analytics.authorsVsSponsors.classifications.filter((item) => {
      const entry = entryById.get(item.recordId);
      const status = entry ? resolveLeadStatus(entry) : 'to_review';

      if (auditFilter === 'authors' && item.category !== 'authors') return false;
      if (auditFilter === 'sponsors' && item.category !== 'sponsors') return false;
      if (
        auditFilter === 'publishing_organisations' &&
        item.category !== 'publishing_organisations'
      )
        return false;
      if (auditFilter === 'sent' && !isEmailSentStatus(status)) return false;
      if (auditFilter === 'engaged' && status !== 'engaged') return false;
      if (auditFilter === 'qualified' && status !== 'qualified') return false;
      if (
        auditFilter === 'to_review' &&
        status !== 'to_review' &&
        status !== 'more_research' &&
        status !== 'personalized'
      )
        return false;
      if (auditFilter === 'rejected' && status !== 'rejected') return false;
      if (auditFilter === 'needs_sync' && !item.needsUpdate) return false;

      if (q) {
        const role = (entry?.record.role || entry?.seed.role || '').toLowerCase();
        const org = (entry?.record.organisation || entry?.seed.organisation || '').toLowerCase();
        const haystack =
          `${item.name} ${item.entityKind} ${role} ${org} ${item.currentTargetType} ${item.reason}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [analytics, auditFilter, auditSearch, entryById]);

  const filteredGenericAssignments = useMemo(() => {
    if (!analytics) return [];
    const q = auditSearch.trim().toLowerCase();
    return analytics.targetCategoryAssignments.filter((item) => {
      const entry = entryById.get(item.recordId);
      const status = entry ? resolveLeadStatus(entry) : 'to_review';

      if (genericAuditFilter === 'sent') {
        if (!isEmailSentStatus(status)) return false;
      } else if (genericAuditFilter === 'engaged') {
        if (status !== 'engaged') return false;
      } else if (genericAuditFilter === 'qualified') {
        if (status !== 'qualified') return false;
      } else if (genericAuditFilter === 'to_review') {
        if (status !== 'to_review' && status !== 'more_research' && status !== 'personalized') {
          return false;
        }
      } else if (genericAuditFilter === 'rejected') {
        if (status !== 'rejected') return false;
      } else if (genericAuditFilter.startsWith('cat:')) {
        const catId = genericAuditFilter.slice(4);
        if (item.categoryId !== catId) return false;
      }

      if (q) {
        const haystack = `${item.name} ${item.entityKind} ${item.role ?? ''} ${item.organisation ?? ''} ${item.categoryLabel}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [analytics, genericAuditFilter, auditSearch, entryById]);

  if (!bundle || !analytics) return null;

  const { project } = bundle;
  const brief = project.structured_brief;
  const title = brief?.project.name || project.name || activeProject?.name || 'Active campaign';
  const split = analytics.authorsVsSponsors;
  const canPersistSplit = capabilities.canEdit && !isGuest;
  const showSplitSection = split.isApplicable;
  const totalToReviewUnsent = analytics.totalToReview + analytics.totalPersonalized;
  const totalWaiting = totalToReviewUnsent + analytics.totalMoreResearch;

  async function handleSeparateAndAnalyze(useAiForAll: boolean) {
    if (!canPersistSplit || syncing || reanalyzingAll) return;
    setSyncError(null);
    setSyncNotice(null);
    if (useAiForAll) setReanalyzingAll(true);
    else setSyncing(true);

    try {
      const response = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/categorize-entrants`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'separate_and_analyze',
            useAiRefinement: true,
            useAiForAll,
          }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as CategorizeApiResponse;
      if (!response.ok) {
        throw new Error(data.error || `Failed to categorize prospects (${response.status}).`);
      }

      await reload();
      setSyncNotice(
        `Saved to MARCOM database: ${data.authorsCount ?? split.authors.found} Authors (${data.authorsEmailsSent ?? split.authors.emailsSent} sent), ${data.sponsorsCount ?? split.sponsors.found} Sponsors (${data.sponsorsEmailsSent ?? split.sponsors.emailsSent} sent), and ${data.publishingOrganisationsCount ?? split.publishingOrganisations.found} Publishing Organisations (${data.publishingOrganisationsEmailsSent ?? split.publishingOrganisations.emailsSent} sent). Updated ${data.updatedProspects ?? 0} prospect record${data.updatedProspects === 1 ? '' : 's'}.`,
      );
    } catch (error) {
      setSyncError(
        error instanceof Error ? error.message : 'Unable to save campaign categories.',
      );
    } finally {
      setSyncing(false);
      setReanalyzingAll(false);
    }
  }

  async function handleManualOverride(
    item: ProspectCategoryClassification,
    nextCategory: MayaCategoryKey,
  ) {
    if (!canPersistSplit || overridingId || nextCategory === item.category) return;
    setOverridingId(item.recordId);
    setSyncError(null);
    setSyncNotice(null);

    const nextLabel =
      nextCategory === 'authors'
        ? 'Authors'
        : nextCategory === 'publishing_organisations'
          ? 'Publishing Organisations'
          : 'Sponsors';

    try {
      const response = await authenticatedFetch(
        `/api/projects/${encodeURIComponent(projectId)}/categorize-entrants`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'override_prospects',
            overrides: { [item.recordId]: nextCategory },
          }),
        },
      );
      const data = (await response.json().catch(() => ({}))) as CategorizeApiResponse;
      if (!response.ok) {
        throw new Error(data.error || `Failed to reassign ${item.name}.`);
      }
      await reload();
      setSyncNotice(`Reassigned ${item.name} to ${nextLabel} in the database.`);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : 'Unable to update prospect category.');
    } finally {
      setOverridingId(null);
    }
  }

  return (
    <PageFrame className="max-w-[1180px] gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className={`${serif} m-0 text-[32px]`}>Analytics</h1>
          <p className="m-0 text-sm text-[#A7ADB8]">
            Exact status of every lead found, sent, engaged, qualified, and rejected for {title}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Pill bg="#12313A" fg="#5ED3DF">
            <Icon name="send" size={12} />
            {analytics.totalEmailsSent} sent with MARCOM ({analytics.sendRatePct}%)
          </Pill>
          {analytics.totalEmailsSent > 0 && (
            <Pill bg="#0F3523" fg="#5BD69A">
              {analytics.responseRatePct}% engaged / qualified
            </Pill>
          )}
          {canPersistSplit && (
            <button
              type="button"
              onClick={() => setShowInboxSyncDialog(true)}
              className={`${btnSecondary} h-8 px-3 text-xs`}
            >
              <Icon name="mail" size={13} />
              Match Inbox Replies → Engaged
            </button>
          )}
        </div>
      </header>

      {syncNotice && !showSplitSection && (
        <div className="flex items-start gap-2 rounded-xl border border-[#1B5740] bg-[#0F2A20] px-4 py-3 text-xs text-[#9BE6C5]">
          <Icon name="check" size={14} className="mt-0.5 text-[#5BD69A]" />
          <span>{syncNotice}</span>
        </div>
      )}

      {/* Project-wide Lead Status Overview — Every Single Lead Accounted For */}
      <section className={`${card} flex flex-col gap-5 p-6`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <Eyebrow color="#A7ADB8">Project Pipeline · Every Single Lead</Eyebrow>
            <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">
              Where all {plural(analytics.totalFound, 'lead')} are right now
            </h2>
          </div>
          {showSplitSection ? (
            <span className="text-xs text-[#A7ADB8]">
              <strong className="text-[#9BE6EE]">{split.authors.found} Authors</strong> ·{' '}
              <strong className="text-[#8EE6B6]">{split.sponsors.found} Sponsors</strong> ·{' '}
              <strong className="text-[#CFC8FF]">
                {split.publishingOrganisations.found} Publishing Orgs
              </strong>
            </span>
          ) : (
            analytics.targetCategories.length > 0 && (
              <span className="text-xs text-[#A7ADB8]">
                {analytics.targetCategories.map((cat, index) => {
                  const tone =
                    DYNAMIC_CATEGORY_PALETTE[index % DYNAMIC_CATEGORY_PALETTE.length]!;
                  return (
                    <span key={cat.id}>
                      {index > 0 && ' · '}
                      <strong style={{ color: tone.fg }}>
                        {cat.found} {cat.label}
                      </strong>
                    </span>
                  );
                })}
              </span>
            )
          )}
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(145px,1fr))] gap-3">
          <div className={`${inset} flex flex-col gap-0.5 p-4`}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#8A909C]">
              Total Found
            </span>
            <span className="text-[28px] font-semibold text-[#F1F2F4]">{analytics.totalFound}</span>
            <span className="text-[11.5px] text-[#8A909C]">
              {analytics.totalWithEmail} with email
            </span>
          </div>

          <div className="flex flex-col gap-0.5 rounded-2xl border border-[#235360] bg-[#131D22] p-4">
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#9BE6EE]">
              Sent (MARCOM)
            </span>
            <span className="text-[28px] font-semibold text-[#5ED3DF]">
              {analytics.totalEmailsSent}
            </span>
            <span className="text-[11.5px] text-[#8A909C]">
              {analytics.totalSentOnly} awaiting reply
            </span>
          </div>

          <div className={`${inset} flex flex-col gap-0.5 p-4`}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#5ED3DF]">
              Engaged
            </span>
            <span className="text-[28px] font-semibold text-[#5ED3DF]">
              {analytics.totalEngaged}
            </span>
            <span className="text-[11.5px] text-[#8A909C]">Replied to outreach</span>
          </div>

          <div className={`${inset} flex flex-col gap-0.5 p-4`}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#5BD69A]">
              Qualified
            </span>
            <span className="text-[28px] font-semibold text-[#5BD69A]">
              {analytics.totalQualified}
            </span>
            <span className="text-[11.5px] text-[#8A909C]">Progressed / active</span>
          </div>

          <div className={`${inset} flex flex-col gap-0.5 p-4`}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#F2C36B]">
              To Review
            </span>
            <span className="text-[28px] font-semibold text-[#F2C36B]">{totalWaiting}</span>
            <span className="text-[11.5px] text-[#8A909C]">
              {analytics.totalMoreResearch > 0
                ? `${analytics.totalMoreResearch} deeper research`
                : 'Not sent yet'}
            </span>
          </div>

          <div className={`${inset} flex flex-col gap-0.5 p-4`}>
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#F7B1AA]">
              Rejected
            </span>
            <span className="text-[28px] font-semibold text-[#F7B1AA]">
              {analytics.totalRejected}
            </span>
            <span className="text-[11.5px] text-[#8A909C]">
              {pctOf(analytics.totalRejected, analytics.totalFound)}% of found
            </span>
          </div>
        </div>

        <StatusDistributionBar
          total={analytics.totalFound}
          sentOnly={analytics.totalSentOnly}
          engaged={analytics.totalEngaged}
          qualified={analytics.totalQualified}
          toReview={totalToReviewUnsent}
          moreResearch={analytics.totalMoreResearch}
          rejected={analytics.totalRejected}
        />
      </section>

      {/* Dedicated Authors, Sponsors & Publishing Organisations Breakdown */}
      {showSplitSection && (
        <section className={`${card} flex flex-col gap-5 p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Eyebrow color="#5ED3DF">
                Authors · Sponsors · Publishing Organisations
              </Eyebrow>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="m-0 text-lg font-semibold text-[#F1F2F4]">
                  Category Breakdown
                </h2>
                {split.needsDatabaseSync ? (
                  <Pill bg="#3A2F17" fg="#F2C36B">
                    <Icon name="warning" size={12} />
                    {split.unsyncedProspectCount > 0
                      ? `${split.unsyncedProspectCount} prospect${split.unsyncedProspectCount === 1 ? '' : 's'} ready to update in DB`
                      : 'Brief categories ready to separate into 3 categories'}
                  </Pill>
                ) : (
                  <Pill bg="#0F3523" fg="#5BD69A">
                    <Icon name="check" size={12} />
                    Separated &amp; synced in database
                  </Pill>
                )}
              </div>
              <p className="m-0 max-w-3xl text-xs text-[#A7ADB8]">
                Every lead is classified into <strong>Authors</strong> (individual poets &amp;
                writers), <strong>Sponsors</strong> (corporate CSR brands, philanthropic trusts
                &amp; foundations), or <strong>Publishing Organisations</strong> (book publishers,
                indie/hybrid presses, author services &amp; publishing associations).
              </p>
            </div>

            {canPersistSplit && (
              <div className="flex flex-wrap items-center gap-2">
                {split.needsDatabaseSync ? (
                  <button
                    type="button"
                    disabled={syncing || reanalyzingAll}
                    onClick={() => handleSeparateAndAnalyze(false)}
                    className={`${btnPrimary} h-10 px-4 text-xs`}
                  >
                    {syncing ? (
                      <>
                        <Icon name="spinner" size={14} />
                        Analyzing &amp; saving to database…
                      </>
                    ) : (
                      <>
                        <Icon name="sparkle" size={14} />
                        Separate 3 Categories &amp; Update Database
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={syncing || reanalyzingAll}
                    onClick={() => handleSeparateAndAnalyze(true)}
                    className={`${btnSecondary} h-9 px-3.5 text-xs`}
                  >
                    {reanalyzingAll ? (
                      <>
                        <Icon name="spinner" size={13} />
                        Re-analyzing all prospects…
                      </>
                    ) : (
                      <>
                        <Icon name="refresh" size={13} />
                        Re-analyze all prospects with AI
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>

          {syncNotice && (
            <div className="flex items-center gap-2 rounded-xl border border-[#1A5A3B] bg-[#0F3523]/70 px-4 py-3 text-xs text-[#8EE6B6]">
              <Icon name="check" size={15} />
              <span>{syncNotice}</span>
            </div>
          )}

          {syncError && (
            <div className="flex items-center gap-2 rounded-xl border border-[#4D2420] bg-[#2A1715]/80 px-4 py-3 text-xs text-[#F7B1AA]">
              <Icon name="warning" size={15} />
              <span>{syncError}</span>
            </div>
          )}

          {/* Authors, Sponsors & Publishing Organisations Cards */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <CategorySplitCard
              metrics={split.authors}
              totalCampaignFound={analytics.totalFound}
              accentColor="#5ED3DF"
              badgeBg="#12313A"
              badgeFg="#9BE6EE"
              badgeLabel="Individual Entrants"
            />
            <CategorySplitCard
              metrics={split.sponsors}
              totalCampaignFound={analytics.totalFound}
              accentColor="#5BD69A"
              badgeBg="#0F3523"
              badgeFg="#8EE6B6"
              badgeLabel="Brands & Foundations"
            />
            <CategorySplitCard
              metrics={split.publishingOrganisations}
              totalCampaignFound={analytics.totalFound}
              accentColor="#B1A6FF"
              badgeBg="#211E3A"
              badgeFg="#CFC8FF"
              badgeLabel="Publishers & Press"
            />
          </div>

          {/* Expandable Prospect Classification Audit & Lead Locator Table */}
          {split.classifications.length > 0 && (
            <div className="flex flex-col gap-3 border-t border-[#22262E] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setShowAuditTable((prev) => !prev)}
                  className="inline-flex items-center gap-2 text-xs font-semibold text-[#C9CDD4] transition hover:text-[#F1F2F4]"
                >
                  <Icon name={showAuditTable ? 'chevronDown' : 'chevronRight'} size={14} />
                  <span>
                    Inspect every lead ({plural(split.classifications.length, 'prospect')} ·
                    Category &amp; current status)
                  </span>
                </button>

                {!showAuditTable && (
                  <button
                    type="button"
                    onClick={() => setShowAuditTable(true)}
                    className={`${btnSecondary} h-8 px-3 text-xs`}
                  >
                    View all leads
                  </button>
                )}
              </div>

              {showAuditTable && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: 'all', label: `All (${split.classifications.length})` },
                          { id: 'authors', label: `Authors (${split.authors.found})` },
                          { id: 'sponsors', label: `Sponsors (${split.sponsors.found})` },
                          {
                            id: 'publishing_organisations',
                            label: `Publishing Orgs (${split.publishingOrganisations.found})`,
                          },
                          { id: 'sent', label: `Sent (${analytics.totalEmailsSent})` },
                          { id: 'engaged', label: `Engaged (${analytics.totalEngaged})` },
                          { id: 'qualified', label: `Qualified (${analytics.totalQualified})` },
                          { id: 'to_review', label: `To review (${totalWaiting})` },
                          { id: 'rejected', label: `Rejected (${analytics.totalRejected})` },
                          ...(split.unsyncedProspectCount > 0
                            ? [
                                {
                                  id: 'needs_sync' as const,
                                  label: `Unsynced (${split.unsyncedProspectCount})`,
                                },
                              ]
                            : []),
                        ] satisfies Array<{ id: AuditFilter; label: string }>
                      ).map((tab) => {
                        const active = auditFilter === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => {
                              setAuditFilter(tab.id);
                              setVisibleRows(30);
                            }}
                            className={`rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                              active
                                ? 'border border-[#2E6B75] bg-[#12313A] text-[#9BE6EE]'
                                : 'border border-[#22262E] bg-[#0E1014] text-[#A7ADB8] hover:border-[#3A3F4A] hover:text-[#F1F2F4]'
                            }`}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="relative w-full sm:w-64">
                      <Icon
                        name="search"
                        size={14}
                        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#5C616B]"
                      />
                      <input
                        type="search"
                        value={auditSearch}
                        onChange={(e) => {
                          setAuditSearch(e.target.value);
                          setVisibleRows(30);
                        }}
                        placeholder="Filter leads…"
                        className={`${inputClass} py-1.5 pl-8 text-xs`}
                      />
                    </div>
                  </div>

                  {filteredClassifications.length === 0 ? (
                    <div className="rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-6 text-center text-xs text-[#8A909C]">
                      No leads match this filter.
                    </div>
                  ) : (
                    <div className="flex flex-col divide-y divide-[#1E222A] overflow-hidden rounded-xl border border-[#22262E] bg-[#0E1014]">
                      {filteredClassifications.slice(0, visibleRows).map((item) => {
                        const entry = entryById.get(item.recordId);
                        const status = entry ? resolveLeadStatus(entry) : 'to_review';
                        const statusCfg = LEAD_STATUS_CONFIG[status];
                        const roleOrg = [
                          entry?.record.role || entry?.seed.role,
                          entry?.record.organisation || entry?.seed.organisation,
                        ]
                          .filter(Boolean)
                          .join(' · ');
                        const isOverriding = overridingId === item.recordId;

                        return (
                          <div
                            key={item.recordId}
                            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                          >
                            <div className="flex min-w-[220px] flex-1 flex-col gap-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-[#F1F2F4]">{item.name}</span>
                                <Pill
                                  bg={
                                    item.category === 'authors'
                                      ? '#12313A'
                                      : item.category === 'publishing_organisations'
                                        ? '#211E3A'
                                        : '#0F3523'
                                  }
                                  fg={
                                    item.category === 'authors'
                                      ? '#9BE6EE'
                                      : item.category === 'publishing_organisations'
                                        ? '#CFC8FF'
                                        : '#8EE6B6'
                                  }
                                >
                                  {item.targetType}
                                </Pill>
                                <span className="rounded-md border border-[#2A2F39] bg-[#161920] px-1.5 py-0.5 text-[10.5px] capitalize text-[#A7ADB8]">
                                  {item.entityKind}
                                </span>
                                <Pill bg={statusCfg.bg} fg={statusCfg.fg}>
                                  {statusCfg.shortLabel}
                                </Pill>
                                {item.needsUpdate && (
                                  <span className="text-[11px] text-[#F2C36B]">
                                    was: {item.currentTargetType}
                                  </span>
                                )}
                              </div>
                              {roleOrg && (
                                <span className="text-[11.5px] text-[#A7ADB8]">{roleOrg}</span>
                              )}
                              <span className="text-[11px] text-[#7D8491]">{item.reason}</span>
                            </div>

                            {canPersistSplit && (
                              <div className="flex items-center gap-1.5">
                                {isOverriding && <Icon name="spinner" size={12} />}
                                <select
                                  aria-label={`Category for ${item.name}`}
                                  value={item.category}
                                  disabled={Boolean(overridingId) || syncing || reanalyzingAll}
                                  onChange={(e) =>
                                    void handleManualOverride(
                                      item,
                                      e.target.value as MayaCategoryKey,
                                    )
                                  }
                                  className="h-7 rounded-lg border border-[#2A2F39] bg-[#161920] px-2 text-[11px] font-semibold text-[#F1F2F4] outline-none hover:border-[#3A3F4A] focus:border-[#5ED3DF] disabled:opacity-50"
                                >
                                  <option value="authors">Authors</option>
                                  <option value="sponsors">Sponsors</option>
                                  <option value="publishing_organisations">
                                    Publishing Organisations
                                  </option>
                                </select>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {filteredClassifications.length > visibleRows && (
                    <div className="flex justify-center pt-1">
                      <button
                        type="button"
                        onClick={() => setVisibleRows((prev) => prev + 40)}
                        className={`${btnSecondary} h-8 px-4 text-xs`}
                      >
                        Show more ({filteredClassifications.length - visibleRows} remaining)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Dynamic Category Breakdown for all other projects (Press & every future project) */}
      {!showSplitSection && analytics.targetCategories.length > 0 && (
        <section className={`${card} flex flex-col gap-5 p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Eyebrow color="#5ED3DF">
                Project Categories · {plural(analytics.targetCategories.length, 'category')}
              </Eyebrow>
              <h2 className="m-0 text-lg font-semibold text-[#F1F2F4]">Category Breakdown</h2>
              <p className="m-0 max-w-3xl text-xs text-[#A7ADB8]">
                Automatically reflects the target{' '}
                {analytics.targetCategories.length === 1 ? 'category' : 'categories'} configured for{' '}
                {title}.
              </p>
            </div>
          </div>

          <div
            className={`grid grid-cols-1 gap-4 ${
              analytics.targetCategories.length === 2
                ? 'lg:grid-cols-2'
                : analytics.targetCategories.length >= 3
                  ? 'lg:grid-cols-2 xl:grid-cols-3'
                  : ''
            }`}
          >
            {analytics.targetCategories.map((cat, index) => {
              const tone = DYNAMIC_CATEGORY_PALETTE[index % DYNAMIC_CATEGORY_PALETTE.length]!;
              return (
                <CategorySplitCard
                  key={cat.id}
                  metrics={cat}
                  totalCampaignFound={analytics.totalFound}
                  accentColor={tone.accent}
                  badgeBg={tone.bg}
                  badgeFg={tone.fg}
                  badgeLabel={entityBadgeLabel(cat.entityKind)}
                />
              );
            })}
          </div>

          {analytics.targetCategoryAssignments.length > 0 && (
            <div className="flex flex-col gap-3 border-t border-[#22262E] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setShowAuditTable((prev) => !prev)}
                  className="inline-flex items-center gap-2 text-xs font-semibold text-[#C9CDD4] transition hover:text-[#F1F2F4]"
                >
                  <Icon name={showAuditTable ? 'chevronDown' : 'chevronRight'} size={14} />
                  <span>
                    Inspect every lead ({plural(analytics.targetCategoryAssignments.length, 'prospect')} ·
                    Category &amp; current status)
                  </span>
                </button>

                {!showAuditTable && (
                  <button
                    type="button"
                    onClick={() => setShowAuditTable(true)}
                    className={`${btnSecondary} h-8 px-3 text-xs`}
                  >
                    View all leads
                  </button>
                )}
              </div>

              {showAuditTable && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          {
                            id: 'all',
                            label: `All (${analytics.targetCategoryAssignments.length})`,
                          },
                          ...(analytics.targetCategories.length > 1
                            ? analytics.targetCategories.map((cat) => ({
                                id: `cat:${cat.id}`,
                                label: `${cat.label} (${cat.found})`,
                              }))
                            : []),
                          { id: 'sent', label: `Sent (${analytics.totalEmailsSent})` },
                          { id: 'engaged', label: `Engaged (${analytics.totalEngaged})` },
                          { id: 'qualified', label: `Qualified (${analytics.totalQualified})` },
                          { id: 'to_review', label: `To review (${totalWaiting})` },
                          { id: 'rejected', label: `Rejected (${analytics.totalRejected})` },
                        ] as Array<{ id: string; label: string }>
                      ).map((tab) => {
                        const active = genericAuditFilter === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => {
                              setGenericAuditFilter(tab.id);
                              setVisibleRows(30);
                            }}
                            className={`rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                              active
                                ? 'border border-[#2E6B75] bg-[#12313A] text-[#9BE6EE]'
                                : 'border border-[#22262E] bg-[#0E1014] text-[#A7ADB8] hover:border-[#3A3F4A] hover:text-[#F1F2F4]'
                            }`}
                          >
                            {tab.label}
                          </button>
                        );
                      })}
                    </div>

                    <input
                      type="search"
                      value={auditSearch}
                      onChange={(e) => {
                        setAuditSearch(e.target.value);
                        setVisibleRows(30);
                      }}
                      placeholder="Filter prospects by name, role, org…"
                      className={`${inputClass} h-9 max-w-[280px] text-xs`}
                    />
                  </div>

                  {filteredGenericAssignments.length === 0 ? (
                    <p className="m-0 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-6 text-center text-xs text-[#8A909C]">
                      No prospects match this filter.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {filteredGenericAssignments.slice(0, visibleRows).map((item) => {
                        const entry = entryById.get(item.recordId);
                        const status = entry ? resolveLeadStatus(entry) : 'to_review';
                        const statusCfg = LEAD_STATUS_CONFIG[status];
                        const roleOrg = [item.role, item.organisation].filter(Boolean).join(' · ');
                        const catIdx = Math.max(
                          0,
                          analytics.targetCategories.findIndex((c) => c.id === item.categoryId),
                        );
                        const tone =
                          DYNAMIC_CATEGORY_PALETTE[catIdx % DYNAMIC_CATEGORY_PALETTE.length]!;

                        return (
                          <div
                            key={item.recordId}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-2.5"
                          >
                            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-[#F1F2F4]">
                                  {item.name}
                                </span>
                                <Pill bg={tone.bg} fg={tone.fg}>
                                  {item.categoryLabel}
                                </Pill>
                                <Pill bg={statusCfg.bg} fg={statusCfg.fg}>
                                  {statusCfg.label}
                                </Pill>
                              </div>
                              {roleOrg && (
                                <span className="text-[11.5px] text-[#A7ADB8]">{roleOrg}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {filteredGenericAssignments.length > visibleRows && (
                    <div className="flex justify-center pt-1">
                      <button
                        type="button"
                        onClick={() => setVisibleRows((prev) => prev + 40)}
                        className={`${btnSecondary} h-8 px-4 text-xs`}
                      >
                        Show more ({filteredGenericAssignments.length - visibleRows} remaining)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {showInboxSyncDialog && (
        <MatchInboxRepliesDialog
          onClose={() => setShowInboxSyncDialog(false)}
          onApplied={async (message) => {
            setSyncError(null);
            await reload();
            setSyncNotice(message);
          }}
        />
      )}
    </PageFrame>
  );
}

export default function AnalyticsPage() {
  return (
    <AppShell>
      <ProjectGate>
        <AnalyticsContent />
      </ProjectGate>
    </AppShell>
  );
}
