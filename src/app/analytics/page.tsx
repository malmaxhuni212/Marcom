'use client';

import { useMemo, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import AppShell, { PageFrame, ProjectGate } from '@/components/workspace/AppShell';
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

type AuditFilter = 'all' | 'authors' | 'sponsors' | 'emails_sent' | 'needs_sync';

interface CategorizeApiResponse {
  success?: boolean;
  error?: string;
  targetsUpdated?: boolean;
  updatedProspects?: number;
  updatedPersonalizations?: number;
  authorsCount?: number;
  sponsorsCount?: number;
  authorsEmailsSent?: number;
  sponsorsEmailsSent?: number;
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
  const sharePct =
    totalCampaignFound > 0 ? Math.round((metrics.found / totalCampaignFound) * 100) : 0;
  const sentBarPct =
    metrics.found > 0 ? Math.min(100, Math.round((metrics.emailsSent / metrics.found) * 100)) : 0;
  const personalizedBarPct =
    metrics.found > 0
      ? Math.min(100 - sentBarPct, Math.round((metrics.personalized / metrics.found) * 100))
      : 0;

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
        <span className="text-xs font-medium text-[#A7ADB8]">{sharePct}% of campaign</span>
      </div>

      {/* Hero metrics: Found vs. Emails Sent with MARCOM */}
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-0.5 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-3">
          <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#8A909C]">
            Prospects Found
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
            Emails Sent (MARCOM)
          </span>
          <span
            className="text-[28px] font-semibold leading-tight"
            style={{ color: accentColor }}
          >
            {metrics.emailsSent}
          </span>
          <span className="text-[11.5px] text-[#8A909C]">
            {metrics.sendRatePct}% of {metrics.label.toLowerCase()} reached
          </span>
        </div>
      </div>

      {/* Stacked outreach funnel progress bar */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-[11.5px] text-[#A7ADB8]">
          <span>Outreach progress</span>
          <span>
            {metrics.emailsSent} sent · {metrics.personalized} personalized ·{' '}
            {metrics.toReview + metrics.moreResearch} to review
          </span>
        </div>
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#1F232B]">
          {sentBarPct > 0 && (
            <div
              style={{ width: `${sentBarPct}%`, background: accentColor }}
              className="h-full transition-all"
              title={`Emails sent: ${metrics.emailsSent}`}
            />
          )}
          {personalizedBarPct > 0 && (
            <div
              style={{ width: `${personalizedBarPct}%`, background: '#B1A6FF' }}
              className="h-full opacity-80 transition-all"
              title={`Personalized (ready to send): ${metrics.personalized}`}
            />
          )}
        </div>
      </div>

      {/* Granular stage pills */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs">
        <Pill bg="#12313A" fg="#9BE6EE">
          Sent: {metrics.sentOnly}
        </Pill>
        <Pill bg="#13383F" fg="#5ED3DF">
          Engaged: {metrics.engaged}
        </Pill>
        <Pill bg="#0F3523" fg="#5BD69A">
          Qualified: {metrics.qualified}
        </Pill>
        <Pill bg="#1F1C33" fg="#B1A6FF">
          Personalized: {metrics.personalized}
        </Pill>
        <Pill bg="#3A2F17" fg="#F2C36B">
          To review: {metrics.toReview + metrics.moreResearch}
        </Pill>
        {metrics.rejected > 0 && (
          <Pill bg="#2A1715" fg="#F7B1AA">
            Rejected: {metrics.rejected}
          </Pill>
        )}
      </div>
    </div>
  );
}

function AnalyticsContent() {
  const { bundle } = useWorkspace();
  if (!bundle) return null;
  return <AnalyticsBody key={bundle.projectId} />;
}

function AnalyticsBody() {
  const { bundle, activeProject, reload, capabilities, isGuest } = useWorkspace();
  const [syncing, setSyncing] = useState(false);
  const [reanalyzingAll, setReanalyzingAll] = useState(false);
  const [overridingId, setOverridingId] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [forceShowSplit, setForceShowSplit] = useState(false);
  const [showAuditTable, setShowAuditTable] = useState(false);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');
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
      if (auditFilter === 'emails_sent' && !isEmailSentStatus(status)) return false;
      if (auditFilter === 'needs_sync' && !item.needsUpdate) return false;

      if (q) {
        const role = (entry?.record.role || entry?.seed.role || '').toLowerCase();
        const org = (entry?.record.organisation || entry?.seed.organisation || '').toLowerCase();
        const haystack = `${item.name} ${role} ${org} ${item.currentTargetType} ${item.reason}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [analytics, auditFilter, auditSearch, entryById]);

  if (!bundle || !analytics) return null;

  const { project } = bundle;
  const brief = project.structured_brief;
  const title = brief?.project.name || project.name || activeProject?.name || 'Active campaign';
  const split = analytics.authorsVsSponsors;
  const canPersistSplit = capabilities.canEdit && !isGuest;
  const showSplitSection = split.isApplicable || forceShowSplit;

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
        `Saved to MARCOM database: ${data.authorsCount ?? split.authors.found} Authors (${data.authorsEmailsSent ?? split.authors.emailsSent} emails sent) and ${data.sponsorsCount ?? split.sponsors.found} Sponsors (${data.sponsorsEmailsSent ?? split.sponsors.emailsSent} emails sent). Updated ${data.updatedProspects ?? 0} prospect record${data.updatedProspects === 1 ? '' : 's'}.`,
      );
    } catch (error) {
      setSyncError(
        error instanceof Error ? error.message : 'Unable to save Author/Sponsor categories.',
      );
    } finally {
      setSyncing(false);
      setReanalyzingAll(false);
    }
  }

  async function handleManualOverride(item: ProspectCategoryClassification) {
    if (!canPersistSplit || overridingId) return;
    const nextCategory: MayaCategoryKey = item.category === 'authors' ? 'sponsors' : 'authors';
    setOverridingId(item.recordId);
    setSyncError(null);
    setSyncNotice(null);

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
      setSyncNotice(
        `Reassigned ${item.name} to ${nextCategory === 'authors' ? 'Authors' : 'Sponsors'} in the database.`,
      );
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
            Prospect discovery, category breakdown, and MARCOM email outreach tracking for {title}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Pill bg="#12313A" fg="#5ED3DF">
            <Icon name="send" size={12} />
            {analytics.totalEmailsSent} emails sent ({analytics.sendRatePct}%)
          </Pill>
          {analytics.totalEmailsSent > 0 && (
            <Pill bg="#0F3523" fg="#5BD69A">
              {analytics.responseRatePct}% replied / qualified
            </Pill>
          )}
          {!showSplitSection && bundle.research.length > 0 && (
            <button
              type="button"
              onClick={() => setForceShowSplit(true)}
              className={`${btnSecondary} h-8 px-3 text-xs`}
            >
              <Icon name="users" size={13} />
              Analyze Authors vs. Sponsors
            </button>
          )}
        </div>
      </header>

      {/* Top KPI Cards */}
      <section className="grid grid-cols-[repeat(auto-fit,minmax(190px,1fr))] gap-3">
        <div className={`${card} flex flex-col gap-1 p-5`}>
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#8A909C]">
            Prospects Found
          </span>
          <span className="text-[30px] font-semibold text-[#F1F2F4]">{analytics.totalFound}</span>
          <span className="text-xs text-[#A7ADB8]">
            {analytics.totalWithEmail} with email · {analytics.totalVerified} verified
          </span>
        </div>

        <div className={`${card} flex flex-col gap-1 border-[#235360] bg-[#131D22] p-5`}>
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#9BE6EE]">
            Emails Sent (MARCOM)
          </span>
          <span className="text-[30px] font-semibold text-[#5ED3DF]">
            {analytics.totalEmailsSent}
          </span>
          <span className="text-xs text-[#A7ADB8]">
            {analytics.totalSentOnly} sent · {analytics.totalEngaged} engaged ·{' '}
            {analytics.totalQualified} qualified
          </span>
        </div>

        <div className={`${card} flex flex-col gap-1 p-5`}>
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#8A909C]">
            Personalized (Ready)
          </span>
          <span className="text-[30px] font-semibold text-[#B1A6FF]">
            {analytics.totalPersonalized}
          </span>
          <span className="text-xs text-[#A7ADB8]">
            {analytics.totalDraftsReady} drafts written in MARCOM
          </span>
        </div>

        <div className={`${card} flex flex-col gap-1 p-5`}>
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#8A909C]">
            Waiting for Review
          </span>
          <span className="text-[30px] font-semibold text-[#F2C36B]">
            {analytics.totalToReview + analytics.totalMoreResearch}
          </span>
          <span className="text-xs text-[#A7ADB8]">
            {analytics.totalMoreResearch > 0
              ? `${analytics.totalToReview} to review · ${analytics.totalMoreResearch} more research`
              : `${analytics.totalRejected} rejected`}
          </span>
        </div>

        <div className={`${card} flex flex-col gap-1 p-5`}>
          <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#8A909C]">
            Engaged &amp; Qualified
          </span>
          <span className="text-[30px] font-semibold text-[#5BD69A]">
            {analytics.totalEngaged + analytics.totalQualified}
          </span>
          <span className="text-xs text-[#A7ADB8]">
            {analytics.totalEmailsSent > 0
              ? `${analytics.responseRatePct}% of emailed prospects`
              : 'Replies tracked automatically'}
          </span>
        </div>
      </section>

      {/* Dedicated Authors vs. Sponsors Section */}
      {showSplitSection && (
        <section className={`${card} flex flex-col gap-5 p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <Eyebrow color="#5ED3DF">Category Split · Authors vs. Sponsors</Eyebrow>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="m-0 text-lg font-semibold text-[#F1F2F4]">
                  Authors &amp; Sponsors Breakdown
                </h2>
                {split.needsDatabaseSync ? (
                  <Pill bg="#3A2F17" fg="#F2C36B">
                    <Icon name="warning" size={12} />
                    {!split.targetsSeparated
                      ? `Preview · ${split.unsyncedProspectCount} prospects ready to separate in DB`
                      : `${split.unsyncedProspectCount} unsynced prospect${split.unsyncedProspectCount === 1 ? '' : 's'}`}
                  </Pill>
                ) : (
                  <Pill bg="#0F3523" fg="#5BD69A">
                    <Icon name="check" size={12} />
                    Separated &amp; synced in database
                  </Pill>
                )}
              </div>
              <p className="m-0 max-w-2xl text-xs text-[#A7ADB8]">
                Every prospect in {title} is classified into either <strong>Authors</strong>{' '}
                (individual poets &amp; writers) or <strong>Sponsors</strong> (corporate brands,
                foundations, trusts, publishing services, presses &amp; partners), showing exact
                prospects found and emails sent with MARCOM.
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
                        Analyzing &amp; updating database…
                      </>
                    ) : (
                      <>
                        <Icon name="sparkle" size={14} />
                        Separate Authors &amp; Sponsors &amp; Update Database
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

          {/* Side-by-side Authors & Sponsors Cards */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
              badgeLabel="Organisations & Partners"
            />
          </div>

          {/* Expandable Prospect Classification Audit Table */}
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
                    Inspect &amp; verify all {plural(split.classifications.length, 'prospect')}{' '}
                    (Author vs. Sponsor classification)
                  </span>
                </button>

                {!showAuditTable && (
                  <button
                    type="button"
                    onClick={() => setShowAuditTable(true)}
                    className={`${btnSecondary} h-8 px-3 text-xs`}
                  >
                    Review prospect list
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
                          { id: 'emails_sent', label: `Emails sent (${analytics.totalEmailsSent})` },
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
                        placeholder="Filter prospects…"
                        className={`${inputClass} py-1.5 pl-8 text-xs`}
                      />
                    </div>
                  </div>

                  {filteredClassifications.length === 0 ? (
                    <div className="rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-6 text-center text-xs text-[#8A909C]">
                      No prospects match this filter.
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
                                  bg={item.category === 'authors' ? '#12313A' : '#0F3523'}
                                  fg={item.category === 'authors' ? '#9BE6EE' : '#8EE6B6'}
                                >
                                  {item.targetType}
                                </Pill>
                                <Pill bg={statusCfg.bg} fg={statusCfg.fg}>
                                  {statusCfg.shortLabel}
                                </Pill>
                                {item.needsUpdate && (
                                  <span className="text-[11px] text-[#F2C36B]">
                                    was: {item.currentTargetType}
                                  </span>
                                )}
                              </div>
                              {roleOrg && <span className="text-[11.5px] text-[#A7ADB8]">{roleOrg}</span>}
                              <span className="text-[11px] text-[#7D8491]">{item.reason}</span>
                            </div>

                            {canPersistSplit && (
                              <button
                                type="button"
                                disabled={Boolean(overridingId) || syncing || reanalyzingAll}
                                onClick={() => handleManualOverride(item)}
                                className={`${btnSecondary} h-7 px-2.5 text-[11px]`}
                                title={`Reassign ${item.name} to ${item.category === 'authors' ? 'Sponsors' : 'Authors'}`}
                              >
                                {isOverriding ? (
                                  <Icon name="spinner" size={12} />
                                ) : (
                                  <Icon name="refresh" size={11} />
                                )}
                                Move to {item.category === 'authors' ? 'Sponsors' : 'Authors'}
                              </button>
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

      {/* Breakdown by Target Audience (All Campaigns) */}
      {analytics.targetCategories.length > 0 && (
        <section className={`${card} flex flex-col gap-4 p-6`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <h2 className="m-0 text-base font-semibold text-[#F1F2F4]">
                Breakdown by target category
              </h2>
              <p className="m-0 text-xs text-[#8A909C]">
                Prospects found and MARCOM emails sent per active category in PostgreSQL.
              </p>
            </div>
            <span className="text-xs text-[#8A909C]">
              {plural(analytics.targetCategories.length, 'category', 'categories')}
            </span>
          </div>

          <div className="flex flex-col gap-3">
            {analytics.targetCategories.map((cat) => (
              <div
                key={cat.id}
                className="flex flex-col gap-3 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex max-w-xl flex-col gap-0.5">
                    <span className="text-sm font-semibold text-[#F1F2F4]">{cat.label}</span>
                    {cat.description && (
                      <span className="text-xs text-[#8A909C]">{cat.description}</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <div className="flex flex-col items-end">
                      <span className="text-[10.5px] uppercase tracking-[0.08em] text-[#7D8491]">
                        Found
                      </span>
                      <span className="text-base font-semibold text-[#F1F2F4]">{cat.found}</span>
                    </div>

                    <div className="flex flex-col items-end">
                      <span className="text-[10.5px] uppercase tracking-[0.08em] text-[#7D8491]">
                        Emails Sent
                      </span>
                      <span className="text-base font-semibold text-[#5ED3DF]">
                        {cat.emailsSent}
                      </span>
                    </div>

                    <div className="flex flex-col items-end">
                      <span className="text-[10.5px] uppercase tracking-[0.08em] text-[#7D8491]">
                        Personalized
                      </span>
                      <span className="text-base font-semibold text-[#B1A6FF]">
                        {cat.personalized}
                      </span>
                    </div>

                    <div className="flex flex-col items-end">
                      <span className="text-[10.5px] uppercase tracking-[0.08em] text-[#7D8491]">
                        Engaged / Qualified
                      </span>
                      <span className="text-base font-semibold text-[#5BD69A]">
                        {cat.engaged + cat.qualified}
                      </span>
                    </div>

                    <div className="flex flex-col items-end">
                      <span className="text-[10.5px] uppercase tracking-[0.08em] text-[#7D8491]">
                        To Review
                      </span>
                      <span className="text-base font-semibold text-[#F2C36B]">
                        {cat.toReview + cat.moreResearch}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Progress bar */}
                <div className="flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#1F232B]">
                    <div
                      style={{ width: `${cat.sendRatePct}%` }}
                      className="h-full rounded-full bg-[#5ED3DF] transition-all"
                    />
                  </div>
                  <span className="w-28 text-right text-[11.5px] text-[#A7ADB8]">
                    {cat.sendRatePct}% sent · {cat.withEmail} emails
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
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
