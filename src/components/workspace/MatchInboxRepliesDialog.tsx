'use client';

import { useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import {
  btnPrimary,
  btnSecondary,
  CloseButton,
  Dialog,
  Eyebrow,
  Icon,
  inputClass,
  inset,
  Pill,
} from '@/components/workspace/ui';
import type { ReplyMatchCandidate } from '@/marcom/research/inbox-reply-matcher';
import { LEAD_STATUS_CONFIG } from '@/marcom/research/status';

interface PreviewResponse {
  success?: boolean;
  error?: string;
  queries?: string[];
  matchedQueries?: string[];
  unmatchedQueries?: string[];
  matches?: ReplyMatchCandidate[];
  scannedProjectsCount?: number;
  scannedLeadsCount?: number;
  scannedProjects?: Array<{ projectId: string; projectName: string; leadCount: number }>;
}

interface ApplyResponse {
  success?: boolean;
  error?: string;
  updatedCount?: number;
  skippedQualifiedCount?: number;
  alreadyEngagedCount?: number;
  perProject?: Array<{ projectId: string; projectName: string; updatedCount: number }>;
}

function matchKey(match: Pick<ReplyMatchCandidate, 'projectId' | 'recordId'>): string {
  return `${match.projectId}::${match.recordId}`;
}

export default function MatchInboxRepliesDialog({
  onClose,
  onApplied,
}: {
  onClose: () => void;
  onApplied: (summaryMessage: string) => Promise<void> | void;
}) {
  const [rawText, setRawText] = useState('');
  const [scanning, setScanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const matches = preview?.matches ?? [];
  const eligibleMatches = matches.filter((m) => !m.alreadyEngagedOrQualified);
  const selectedMatches = eligibleMatches.filter((m) => selectedKeys.has(matchKey(m)));

  async function handleScan() {
    if (!rawText.trim() || scanning || applying) return;
    setScanning(true);
    setError(null);

    try {
      const response = await authenticatedFetch('/api/projects/sync-engaged', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'preview', rawText }),
      });
      const data = (await response.json().catch(() => ({}))) as PreviewResponse;
      if (!response.ok) {
        throw new Error(data.error || `Scan failed (${response.status}).`);
      }

      setPreview(data);
      const nextSelected = new Set<string>();
      for (const item of data.matches ?? []) {
        if (!item.alreadyEngagedOrQualified) {
          nextSelected.add(matchKey(item));
        }
      }
      setSelectedKeys(nextSelected);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to scan projects for inbox replies.');
    } finally {
      setScanning(false);
    }
  }

  function toggleSelection(item: ReplyMatchCandidate) {
    if (item.alreadyEngagedOrQualified) return;
    const key = matchKey(item);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleApply() {
    if (selectedMatches.length === 0 || applying || scanning) return;
    setApplying(true);
    setError(null);

    try {
      const response = await authenticatedFetch('/api/projects/sync-engaged', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'apply',
          matches: selectedMatches.map((m) => ({
            projectId: m.projectId,
            recordId: m.recordId,
            matchedQuery: m.matchedQuery,
          })),
        }),
      });
      const data = (await response.json().catch(() => ({}))) as ApplyResponse;
      if (!response.ok) {
        throw new Error(data.error || `Failed to move leads to Engaged (${response.status}).`);
      }

      const updatedCount = data.updatedCount ?? 0;
      const projectSummary = (data.perProject ?? [])
        .map((p) => `${p.projectName}: ${p.updatedCount}`)
        .join(' · ');

      const message =
        updatedCount > 0
          ? `Moved ${updatedCount} lead${updatedCount === 1 ? '' : 's'} to Engaged across your projects${projectSummary ? ` (${projectSummary})` : ''}.`
          : 'No lead statuses needed changing (matched leads were already Engaged or Qualified).';

      await onApplied(message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update matched leads.');
    } finally {
      setApplying(false);
    }
  }

  return (
    <Dialog label="Match Inbox Replies to Engaged" onClose={onClose} width={760}>
      <div className="flex flex-col gap-5 p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Eyebrow color="#5ED3DF">Cross-Project Reply Sync · $0</Eyebrow>
            <h2 className="m-0 text-xl font-semibold text-[#F1F2F4]">
              Match Inbox Replies → Engaged
            </h2>
            <p className="m-0 text-xs leading-relaxed text-[#A7ADB8]">
              Paste replied sender names, emails, or organisations (one per line). MARCOM will scan
              all active projects you can edit, preview every match, and move your selected leads to{' '}
              <strong className="text-[#5ED3DF]">Engaged</strong>.
            </p>
          </div>
          <CloseButton onClick={onClose} />
        </div>

        <div className="flex flex-col gap-2">
          <label
            htmlFor="inbox-reply-queries"
            className="text-xs font-semibold text-[#D6D9DF]"
          >
            Replied senders, emails, or organisations (one per line)
          </label>
          <textarea
            id="inbox-reply-queries"
            rows={6}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            disabled={scanning || applying}
            placeholder={
              'The Daydream Academy <jason@thedaydreamacademy.com>\nPoetry Wales\nPenguin Random House UK\nBlurb (support@blurb.com)'
            }
            className={`${inputClass} resize-y font-mono text-xs leading-relaxed`}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11.5px] text-[#8A909C]">
              Supports emails, domains, &ldquo;Last, First&rdquo; names, acronyms like (PLS)/(ALLi),
              and slash aliases. Qualified leads are never downgraded.
            </span>
            <button
              type="button"
              onClick={() => void handleScan()}
              disabled={!rawText.trim() || scanning || applying}
              className={`${btnSecondary} h-9 px-4 text-xs`}
            >
              {scanning ? <Icon name="spinner" size={13} /> : <Icon name="search" size={13} />}
              {scanning ? 'Scanning all projects…' : 'Scan All Projects'}
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-[#5B2B29] bg-[#2A1715] px-4 py-3 text-xs text-[#F7B1AA]">
            <Icon name="warning" size={14} className="mt-0.5 text-[#F28B82]" />
            <span>{error}</span>
          </div>
        )}

        {preview && (
          <div className={`${inset} flex flex-col gap-3 p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[#D6D9DF]">
                <span>
                  Scanned{' '}
                  <strong className="text-[#F1F2F4]">{preview.scannedProjectsCount ?? 0}</strong>{' '}
                  project{(preview.scannedProjectsCount ?? 0) === 1 ? '' : 's'} (
                  <strong className="text-[#F1F2F4]">{preview.scannedLeadsCount ?? 0}</strong>{' '}
                  leads)
                </span>
                <span className="text-[#5C616B]">·</span>
                <span className="text-[#5ED3DF]">
                  <strong>{matches.length}</strong> match{matches.length === 1 ? '' : 'es'} found
                </span>
              </div>

              {eligibleMatches.length > 0 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedKeys(new Set(eligibleMatches.map((m) => matchKey(m))))
                    }
                    className="text-[11.5px] font-medium text-[#5ED3DF] hover:underline"
                  >
                    Select all ({eligibleMatches.length})
                  </button>
                  <span className="text-[#454B57]">·</span>
                  <button
                    type="button"
                    onClick={() => setSelectedKeys(new Set())}
                    className="text-[11.5px] font-medium text-[#A7ADB8] hover:underline"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            {preview.scannedProjects && preview.scannedProjects.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {preview.scannedProjects.map((proj) => (
                  <span
                    key={proj.projectId}
                    className="rounded-lg border border-[#22262E] bg-[#0E1014] px-2 py-0.5 text-[11px] text-[#A7ADB8]"
                  >
                    {proj.projectName} · {proj.leadCount}
                  </span>
                ))}
              </div>
            )}

            {matches.length === 0 ? (
              <p className="m-0 rounded-xl border border-[#22262E] bg-[#0E1014] px-4 py-5 text-center text-xs text-[#8A909C]">
                No leads matched those lines across your active projects.
              </p>
            ) : (
              <div className="flex max-h-[300px] flex-col gap-1.5 overflow-y-auto pr-1">
                {matches.map((item) => {
                  const key = matchKey(item);
                  const checked = selectedKeys.has(key);
                  const statusCfg = LEAD_STATUS_CONFIG[item.currentStatus];

                  return (
                    <label
                      key={key}
                      className={`flex cursor-pointer items-start justify-between gap-3 rounded-xl border px-3 py-2.5 transition ${
                        item.alreadyEngagedOrQualified
                          ? 'cursor-default border-[#22262E] bg-[#0E1014]/60 opacity-75'
                          : checked
                            ? 'border-[#235D67] bg-[#10242A]/70'
                            : 'border-[#22262E] bg-[#0E1014] hover:border-[#2E3440]'
                      }`}
                    >
                      <div className="flex min-w-0 items-start gap-2.5">
                        <input
                          type="checkbox"
                          checked={item.alreadyEngagedOrQualified ? false : checked}
                          disabled={item.alreadyEngagedOrQualified || applying}
                          onChange={() => toggleSelection(item)}
                          className="mt-1 h-4 w-4 accent-[#5ED3DF]"
                        />
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[#F1F2F4]">
                              {item.prospectName}
                            </span>
                            <Pill bg="#1D222C" fg="#CFC8FF" className="px-2 py-0 text-[10.5px]">
                              {item.projectName}
                            </Pill>
                            <Pill
                              bg={statusCfg.bg}
                              fg={statusCfg.fg}
                              className="px-2 py-0 text-[10.5px]"
                            >
                              {statusCfg.label}
                            </Pill>
                            {item.alreadyEngagedOrQualified ? (
                              <span className="text-[10.5px] font-medium text-[#5BD69A]">
                                {item.isQualified ? 'Kept Qualified' : 'Already Engaged'}
                              </span>
                            ) : (
                              <span className="text-[10.5px] font-medium text-[#5ED3DF]">
                                → Engaged
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#8A909C]">
                            {item.organisation &&
                              item.organisation.toLowerCase() !==
                                item.prospectName.toLowerCase() && (
                                <span>{item.organisation}</span>
                              )}
                            {item.email && <span>{item.email}</span>}
                            <span className="text-[#A7ADB8]">{item.matchReason}</span>
                          </div>
                          <span className="truncate text-[10.5px] text-[#6E7582]">
                            Matched line: &ldquo;{item.matchedQuery}&rdquo;
                          </span>
                        </div>
                      </div>

                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          item.confidence === 'high'
                            ? 'bg-[#0F3523] text-[#5BD69A]'
                            : 'bg-[#3A2F17] text-[#F2C36B]'
                        }`}
                      >
                        {item.confidence === 'high' ? 'High' : 'Medium'}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            {preview.unmatchedQueries && preview.unmatchedQueries.length > 0 && (
              <div className="rounded-xl border border-[#22262E] bg-[#0E1014] px-3 py-2 text-[11px] text-[#8A909C]">
                <strong className="text-[#A7ADB8]">
                  Not found in any project ({preview.unmatchedQueries.length}):
                </strong>{' '}
                {preview.unmatchedQueries.join(' · ')}
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#22262E] pt-4">
          <button
            type="button"
            onClick={onClose}
            disabled={applying}
            className={`${btnSecondary} h-10 px-4 text-xs`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleApply()}
            disabled={selectedMatches.length === 0 || applying || scanning}
            className={`${btnPrimary} h-10 px-5 text-xs`}
          >
            {applying ? <Icon name="spinner" size={14} /> : <Icon name="check" size={14} />}
            {applying
              ? 'Updating leads…'
              : `Move ${selectedMatches.length} Lead${selectedMatches.length === 1 ? '' : 's'} to Engaged`}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
