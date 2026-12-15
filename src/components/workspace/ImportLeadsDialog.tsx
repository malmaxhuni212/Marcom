'use client';

import { useMemo, useRef, useState } from 'react';
import { authenticatedFetch } from '@/auth/client';
import {
  autoMapImportColumns,
  IMPORT_FIELD_KEYS,
  MAX_IMPORT_LEADS,
  normalizeImportedLeadRows,
  parseLeadImportText,
  type ImportColumnMapping,
  type ImportFieldKey,
} from '@/marcom/research/csv-import';
import { LEAD_STATUS_CONFIG, resolveLeadStatus } from '@/marcom/research/status';
import type { ResearchEntry } from '@/marcom/schemas/research-record';
import { useWorkspace } from './WorkspaceContext';
import { CloseButton, Dialog, Icon, btnPrimary, btnSecondary, serif } from './ui';

const FIELD_LABELS: Record<ImportFieldKey, string> = {
  name: 'Name',
  organisation: 'Organisation',
  role: 'Role / Title',
  email: 'Email',
  website: 'Website URL',
  linkedin: 'LinkedIn URL',
  social: 'Social URL',
  country: 'Country',
  location: 'Location / City',
  notes: 'Notes / Info',
  entity_kind: 'Entity Type',
};

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function normalizeUrlForCheck(raw: string | undefined): string {
  if (!raw) return '';
  try {
    const u = new URL(raw.trim());
    return `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * 4-Stage Waterfall Bulk Lead Import Modal (CSV upload or spreadsheet paste, up to 200 leads).
 * Stages 1 & 2 run automatically (free website fetch + cheap batched fit scoring).
 * Stages 3 & 4 (email lookup + selective deep research) are unchecked by default.
 */
export default function ImportLeadsDialog() {
  const {
    bundle,
    importDialog,
    closeImportLeads,
    startLeadImport,
    reload,
    researchRun,
    isGuest,
    canUsePaidModels,
  } = useWorkspace();

  const targets = bundle?.project.structured_brief?.targets ?? [];
  const [inputMode, setInputMode] = useState<'csv' | 'paste' | 'json'>('csv');
  const [rawText, setRawText] = useState('');
  const [jsonEntries, setJsonEntries] = useState<ResearchEntry[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [targetId, setTargetId] = useState(importDialog.targetId ?? targets[0]?.id ?? '');
  const [mappingOverride, setMappingOverride] = useState<ImportColumnMapping | null>(null);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  // Stages 3 & 4 are explicitly UNCHECKED by default to keep spend minimal until reviewed.
  const [autoFindEmails, setAutoFindEmails] = useState(false);
  const [autoEmailMinFit, setAutoEmailMinFit] = useState(7);
  const [autoDeepResearch, setAutoDeepResearch] = useState(false);
  const [autoDeepResearchMinFit, setAutoDeepResearchMinFit] = useState(7);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);

  const table = useMemo(
    () => (inputMode === 'json' ? parseLeadImportText('') : parseLeadImportText(rawText)),
    [inputMode, rawText],
  );
  const autoMapping = useMemo(() => autoMapImportColumns(table), [table]);
  const effectiveMapping = mappingOverride ?? autoMapping;

  const parsedLeads = useMemo(
    () => (inputMode === 'json' ? [] : normalizeImportedLeadRows(table, effectiveMapping, MAX_IMPORT_LEADS)),
    [inputMode, table, effectiveMapping],
  );

  const jsonStats = useMemo(() => {
    const existing = bundle?.research ?? [];
    const existingNames = new Set<string>();
    const existingEmails = new Set<string>();
    for (const entry of existing) {
      if (entry.record.identity.name) existingNames.add(normalizeKey(entry.record.identity.name));
      if (entry.seed.name) existingNames.add(normalizeKey(entry.seed.name));
      for (const c of entry.record.public_contact) {
        if (c.kind === 'email') existingEmails.add(c.value.trim().toLowerCase());
      }
      for (const kc of entry.record.key_contacts ?? []) {
        if (kc.email) existingEmails.add(kc.email.trim().toLowerCase());
      }
    }
    let dupCount = 0;
    const byStatus: Record<string, number> = {};
    for (const entry of jsonEntries) {
      const name = entry.record?.identity?.name || entry.seed?.name || '';
      const emails = (entry.record?.public_contact ?? [])
        .filter((c) => c.kind === 'email' && c.value?.includes('@'))
        .map((c) => c.value.trim().toLowerCase());
      const hit =
        (name && existingNames.has(normalizeKey(name))) ||
        emails.some((e) => existingEmails.has(e));
      if (hit) dupCount += 1;
      const st = resolveLeadStatus(entry);
      byStatus[st] = (byStatus[st] ?? 0) + 1;
    }
    return {
      total: jsonEntries.length,
      duplicates: dupCount,
      newCount: Math.max(0, jsonEntries.length - dupCount),
      byStatus,
    };
  }, [bundle?.research, jsonEntries]);

  const duplicateStats = useMemo(() => {
    const existing = bundle?.research ?? [];
    const existingNames = new Set<string>();
    const existingEmails = new Set<string>();
    const existingUrls = new Set<string>();
    for (const entry of existing) {
      if (entry.record.identity.name) existingNames.add(normalizeKey(entry.record.identity.name));
      if (entry.seed.name) existingNames.add(normalizeKey(entry.seed.name));
      for (const c of entry.record.public_contact) {
        if (c.kind === 'email') existingEmails.add(c.value.trim().toLowerCase());
      }
      for (const kc of entry.record.key_contacts ?? []) {
        if (kc.email) existingEmails.add(kc.email.trim().toLowerCase());
      }
      for (const w of entry.record.websites) existingUrls.add(normalizeUrlForCheck(w.url));
      for (const s of entry.record.social_profiles) existingUrls.add(normalizeUrlForCheck(s.profile_url));
    }
    let dupCount = 0;
    for (const lead of parsedLeads) {
      const hit =
        (lead.email && existingEmails.has(lead.email.toLowerCase())) ||
        (lead.website && existingUrls.has(normalizeUrlForCheck(lead.website))) ||
        (lead.linkedin && existingUrls.has(normalizeUrlForCheck(lead.linkedin))) ||
        existingNames.has(normalizeKey(lead.name));
      if (hit) dupCount += 1;
    }
    return {
      duplicates: dupCount,
      newCount: Math.max(0, parsedLeads.length - dupCount),
      withEmail: parsedLeads.filter((l) => Boolean(l.email)).length,
      withWebsite: parsedLeads.filter((l) => Boolean(l.website)).length,
    };
  }, [bundle?.research, parsedLeads]);

  if (!importDialog.open || !bundle) return null;

  const running = researchRun?.status === 'running';
  const selectedTarget = targets.find((t) => t.id === targetId) ?? targets[0];
  const leadsToProcess =
    inputMode === 'json'
      ? skipDuplicates
        ? jsonStats.newCount
        : jsonStats.total
      : skipDuplicates
        ? duplicateStats.newCount
        : parsedLeads.length;
  const estBatches = Math.max(1, Math.ceil(leadsToProcess / 10));
  const estLowCost = Math.max(0.01, Number(((leadsToProcess / 200) * 0.25).toFixed(2)));

  const parseJsonPayload = (text: string): ResearchEntry[] => {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : null;
    if (!list || list.length === 0) {
      throw new Error('JSON file must contain an array of MARCOM lead records (or { "entries": [...] }).');
    }
    const valid = list.filter(
      (item): item is ResearchEntry =>
        Boolean(item && typeof item === 'object' && 'record' in item && 'seed' in item),
    );
    if (valid.length === 0) {
      throw new Error('No valid MARCOM prospect records found in this JSON file.');
    }
    return valid.slice(0, MAX_IMPORT_LEADS);
  };

  const handleJsonFileChange = async (file: File | null) => {
    if (!file) return;
    setLocalError(null);
    setFileName(file.name);
    try {
      const text = await file.text();
      const entries = parseJsonPayload(text);
      setJsonEntries(entries);
      setInputMode('json');
    } catch (err) {
      setJsonEntries([]);
      setLocalError(err instanceof Error ? err.message : 'Could not parse the selected JSON file.');
    }
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.json')) {
      await handleJsonFileChange(file);
      return;
    }
    setLocalError(null);
    setFileName(file.name);
    setMappingOverride(null);
    try {
      const text = await file.text();
      setRawText(text);
    } catch {
      setLocalError('Could not read the selected file. Please try a UTF-8 CSV or paste the rows.');
    }
  };

  const updateMapping = (field: ImportFieldKey, value: string) => {
    const next: ImportColumnMapping = { ...effectiveMapping };
    if (value === '') {
      delete next[field];
    } else {
      next[field] = Number(value);
    }
    setMappingOverride(next);
  };

  const handleSubmit = async () => {
    if (running || submitting || isGuest) return;

    if (inputMode === 'json') {
      if (jsonEntries.length === 0) {
        setLocalError('Upload a MARCOM JSON lead file first.');
        return;
      }
      if (leadsToProcess === 0) {
        setLocalError('All leads in this JSON file are already in this project. Uncheck "Skip duplicates" to update them.');
        return;
      }
      setLocalError(null);
      setSubmitting(true);
      try {
        const res = await authenticatedFetch(
          `/api/projects/${encodeURIComponent(bundle.projectId)}/restore-leads`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              entries: jsonEntries,
              skipDuplicates,
            }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          throw new Error(data.error || `Failed to import MARCOM JSON (${res.status}).`);
        }
        await reload();
        closeImportLeads();
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : 'Could not import MARCOM JSON leads.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!selectedTarget) return;
    if (parsedLeads.length === 0) {
      setLocalError('Add at least one valid lead row before starting.');
      return;
    }
    if (leadsToProcess === 0) {
      setLocalError('All rows match existing leads in this project. Uncheck "Skip duplicates" to re-analyze them.');
      return;
    }
    setLocalError(null);
    setSubmitting(true);
    try {
      const ok = await startLeadImport({
        targetId: selectedTarget.id,
        targetLabel: selectedTarget.target_type,
        leads: parsedLeads,
        skipDuplicates,
        autoFindEmails,
        autoEmailMinFit,
        autoDeepResearch: canUsePaidModels ? autoDeepResearch : false,
        autoDeepResearchMinFit,
      });
      if (ok) {
        closeImportLeads();
      }
    } catch (err) {
      setLocalError((err as Error).message || 'Could not start lead import.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog label="Import & Analyze Leads" onClose={closeImportLeads} width={780}>
      <div className="flex items-start justify-between gap-4 px-7 pb-2 pt-7">
        <div className="flex flex-col gap-1.5">
          <h1 className={`${serif} m-0 text-[26px] text-[#F1F2F4]`}>Import existing leads</h1>
          <p className="m-0 text-sm leading-relaxed text-[#A7ADB8]">
            Upload a CSV or paste up to {MAX_IMPORT_LEADS} leads with existing info &amp; links. MARCOM runs a low-spend 4-Stage Waterfall so you never waste research credits on low-fit leads.
          </p>
        </div>
        <CloseButton onClick={closeImportLeads} />
      </div>

      <div className="flex max-h-[72vh] flex-col gap-5 overflow-y-auto px-7 pb-6 pt-4">
        {isGuest && (
          <div className="rounded-xl border border-[#5A3A38] bg-[#1C1517] px-4 py-3 text-xs text-[#F7B1AA]">
            Bulk lead import requires a signed-in team workspace with database persistence.
          </div>
        )}

        {/* Target Audience Selector (CSV / Paste modes) */}
        {inputMode !== 'json' && targets.length > 0 && (
          <div className="flex flex-col gap-2">
            <label className="text-xs font-semibold uppercase tracking-wide text-[#9BA1AE]">
              Evaluate against Target Audience
            </label>
            <div className="grid gap-2 sm:grid-cols-2">
              {targets.map((target) => {
                const active = target.id === selectedTarget?.id;
                return (
                  <button
                    key={target.id}
                    type="button"
                    onClick={() => setTargetId(target.id)}
                    className={`flex flex-col items-start gap-0.5 rounded-xl border px-3.5 py-2.5 text-left transition ${
                      active
                        ? 'border-[#2E6B75] bg-[#12313A] text-[#F1F2F4]'
                        : 'border-[#2A2F39] bg-[#0E1014] text-[#C9CDD4] hover:border-[#3A3F4A]'
                    }`}
                  >
                    <span className="text-sm font-semibold capitalize">{target.target_type}</span>
                    <span className="line-clamp-1 text-xs text-[#8A909C]">
                      {target.description || target.entity_kind}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Input Mode Tabs */}
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setInputMode('csv')}
              className={`rounded-lg border px-3.5 py-1.5 text-xs font-semibold transition ${
                inputMode === 'csv'
                  ? 'border-[#5ED3DF] bg-[#12313A] text-[#9BE6EE]'
                  : 'border-[#2A2F39] bg-[#0E1014] text-[#A7ADB8] hover:border-[#3A3F4A]'
              }`}
            >
              Upload CSV file
            </button>
            <button
              type="button"
              onClick={() => setInputMode('paste')}
              className={`rounded-lg border px-3.5 py-1.5 text-xs font-semibold transition ${
                inputMode === 'paste'
                  ? 'border-[#5ED3DF] bg-[#12313A] text-[#9BE6EE]'
                  : 'border-[#2A2F39] bg-[#0E1014] text-[#A7ADB8] hover:border-[#3A3F4A]'
              }`}
            >
              Paste from Sheets / Excel / List
            </button>
            <button
              type="button"
              onClick={() => setInputMode('json')}
              className={`rounded-lg border px-3.5 py-1.5 text-xs font-semibold transition ${
                inputMode === 'json'
                  ? 'border-[#5BD69A] bg-[#0F3523] text-[#8EE6B6]'
                  : 'border-[#2A2F39] bg-[#0E1014] text-[#A7ADB8] hover:border-[#3A3F4A]'
              }`}
            >
              Restore MARCOM JSON ($0)
            </button>
            {(rawText.trim() || jsonEntries.length > 0) && (
              <button
                type="button"
                onClick={() => {
                  setRawText('');
                  setJsonEntries([]);
                  setFileName(null);
                  setMappingOverride(null);
                  setLocalError(null);
                }}
                className="ml-auto text-xs font-medium text-[#8A909C] hover:text-[#F1F2F4]"
              >
                Clear input
              </button>
            )}
          </div>

          {inputMode === 'json' ? (
            <div className="flex flex-col gap-3">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0] ?? null;
                  void handleJsonFileChange(dropped);
                }}
                onClick={() => jsonInputRef.current?.click()}
                className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[#1F4A33] bg-[#0E1014] px-6 py-7 text-center transition hover:border-[#5BD69A]"
              >
                <input
                  ref={jsonInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => void handleJsonFileChange(e.target.files?.[0] ?? null)}
                />
                <Icon name="upload" size={22} className="text-[#5BD69A]" />
                <span className="text-sm font-semibold text-[#F1F2F4]">
                  {fileName && jsonEntries.length > 0
                    ? `Loaded: ${fileName} (${jsonEntries.length} leads)`
                    : 'Click to upload MARCOM JSON transfer file or drag & drop here'}
                </span>
                <span className="text-xs text-[#8A909C]">
                  Imports pre-researched MARCOM leads directly at $0 AI cost while preserving exact categories (Authors / Sponsors) and statuses (Sent, To Review, etc.).
                </span>
              </div>

              {jsonStats.total > 0 && (
                <div className="flex flex-col gap-2.5 rounded-2xl border border-[#1F4A33] bg-[#10261B]/50 p-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full border border-[#2F6B4B] bg-[#10261B] px-2.5 py-0.5 font-semibold text-[#8EE6B6]">
                        {jsonStats.total} MARCOM lead{jsonStats.total === 1 ? '' : 's'} ready ($0)
                      </span>
                      {Object.entries(jsonStats.byStatus).map(([st, cnt]) => {
                        const cfg = LEAD_STATUS_CONFIG[st as keyof typeof LEAD_STATUS_CONFIG];
                        return (
                          <span
                            key={st}
                            className="rounded-full border border-[#2A2F39] bg-[#12151C] px-2.5 py-0.5 font-semibold text-[#F1F2F4]"
                          >
                            {cnt} {cfg ? cfg.shortLabel : st}
                          </span>
                        );
                      })}
                      {jsonStats.duplicates > 0 && (
                        <span className="rounded-full border border-[#4A3B17] bg-[#231D10] px-2.5 py-0.5 font-semibold text-[#F2C36B]">
                          {jsonStats.duplicates} duplicate{jsonStats.duplicates === 1 ? '' : 's'} in project
                        </span>
                      )}
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#C9CDD4]">
                      <input
                        type="checkbox"
                        checked={skipDuplicates}
                        onChange={(e) => setSkipDuplicates(e.target.checked)}
                        className="h-3.5 w-3.5 accent-[#5BD69A]"
                      />
                      Skip duplicates ({jsonStats.duplicates})
                    </label>
                  </div>
                </div>
              )}
            </div>
          ) : inputMode === 'csv' ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = e.dataTransfer.files?.[0] ?? null;
                void handleFileChange(dropped);
              }}
              onClick={() => fileInputRef.current?.click()}
              className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[#3A3F4A] bg-[#0E1014] px-6 py-7 text-center transition hover:border-[#5ED3DF]"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                className="hidden"
                onChange={(e) => void handleFileChange(e.target.files?.[0] ?? null)}
              />
              <Icon name="upload" size={22} className="text-[#5ED3DF]" />
              <span className="text-sm font-semibold text-[#F1F2F4]">
                {fileName ? `Loaded: ${fileName}` : 'Click to upload CSV or drag & drop here'}
              </span>
              <span className="text-xs text-[#8A909C]">
                Supports Name, Organisation, Role, Email, Website, LinkedIn, Social URLs, Country &amp; Notes (up to {MAX_IMPORT_LEADS} leads)
              </span>
            </div>
          ) : (
            <textarea
              value={rawText}
              onChange={(e) => {
                setRawText(e.target.value);
                setMappingOverride(null);
                setLocalError(null);
              }}
              rows={6}
              placeholder={`Paste rows directly from Google Sheets, Excel, or CSV:\nName, Organisation, Website, Email, Notes\nJane Doe, Indie Press, https://indiepress.org, jane@indiepress.org, Poetry publisher in UK`}
              className="w-full rounded-2xl border border-[#2A2F39] bg-[#0E1014] p-3.5 font-mono text-xs leading-relaxed text-[#F1F2F4] outline-none placeholder:text-[#5C616B] focus:border-[#5ED3DF]"
            />
          )}
        </div>

        {/* Column Mapping & Preview */}
        {parsedLeads.length > 0 && (
          <div className="flex flex-col gap-3 rounded-2xl border border-[#2A2F39] bg-[#12151C] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full border border-[#2F6B4B] bg-[#10261B] px-2.5 py-0.5 font-semibold text-[#8EE6B6]">
                  {parsedLeads.length} lead{parsedLeads.length === 1 ? '' : 's'} parsed
                </span>
                {table.rows.length > MAX_IMPORT_LEADS && (
                  <span className="rounded-full border border-[#4A3B17] bg-[#231D10] px-2.5 py-0.5 font-semibold text-[#F2C36B]">
                    Capped at {MAX_IMPORT_LEADS} leads per import ({table.rows.length} rows in input)
                  </span>
                )}
                <span className="text-[#A7ADB8]">
                  {duplicateStats.withWebsite} with website · {duplicateStats.withEmail} with email
                </span>
                {duplicateStats.duplicates > 0 && (
                  <span className="rounded-full border border-[#4A3B17] bg-[#231D10] px-2.5 py-0.5 font-semibold text-[#F2C36B]">
                    {duplicateStats.duplicates} duplicate{duplicateStats.duplicates === 1 ? '' : 's'} in project
                  </span>
                )}
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#C9CDD4]">
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  onChange={(e) => setSkipDuplicates(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[#5ED3DF]"
                />
                Skip duplicates ({duplicateStats.duplicates})
              </label>
            </div>

            {/* Compact column mapping row when multiple columns exist */}
            {table.headers.length > 1 && (
              <details className="rounded-xl border border-[#22262E] bg-[#0E1014] px-3 py-2">
                <summary className="cursor-pointer text-xs font-semibold text-[#9BE6EE]">
                  Column mapping (auto-detected — click to adjust)
                </summary>
                <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {IMPORT_FIELD_KEYS.map((field) => (
                    <label key={field} className="flex flex-col gap-1 text-[11px] text-[#8A909C]">
                      <span>{FIELD_LABELS[field]}</span>
                      <select
                        value={effectiveMapping[field] !== undefined ? String(effectiveMapping[field]) : ''}
                        onChange={(e) => updateMapping(field, e.target.value)}
                        className="rounded-lg border border-[#2A2F39] bg-[#171A20] px-2 py-1 text-xs text-[#F1F2F4] outline-none"
                      >
                        <option value="">— Ignore / Auto —</option>
                        {table.headers.map((header, idx) => (
                          <option key={`${field}-${idx}`} value={String(idx)}>
                            {header}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </details>
            )}

            {/* Preview first 5 leads */}
            <div className="overflow-x-auto rounded-xl border border-[#22262E]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#22262E] bg-[#0E1014] text-[#8A909C]">
                    <th className="px-3 py-2 font-semibold">Name</th>
                    <th className="px-3 py-2 font-semibold">Org / Role</th>
                    <th className="px-3 py-2 font-semibold">Website / Link</th>
                    <th className="px-3 py-2 font-semibold">Email</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedLeads.slice(0, 5).map((lead, idx) => (
                    <tr key={idx} className="border-b border-[#1E222A] last:border-b-0">
                      <td className="px-3 py-2 font-medium text-[#F1F2F4]">{lead.name}</td>
                      <td className="px-3 py-2 text-[#A7ADB8]">
                        {[lead.organisation, lead.role].filter(Boolean).join(' · ') || '—'}
                      </td>
                      <td className="max-w-[200px] truncate px-3 py-2 text-[#9BE6EE]">
                        {lead.website || lead.linkedin || '—'}
                      </td>
                      <td className="px-3 py-2 text-[#8EE6B6]">{lead.email || 'Missing'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {parsedLeads.length > 5 && (
                <div className="bg-[#0E1014] px-3 py-1.5 text-[11px] text-[#8A909C]">
                  …and {parsedLeads.length - 5} more lead{parsedLeads.length - 5 === 1 ? '' : 's'}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Waterfall Controls (CSV / Paste modes) */}
        {inputMode !== 'json' && (
        <div className="flex flex-col gap-3 rounded-2xl border border-[#2A2F39] bg-[#0E1014] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-[#9BE6EE]">
              Waterfall Import Settings
            </span>
            <span className="text-[11px] text-[#8A909C]">
              {leadsToProcess > 0
                ? `Stages 1–2: ~${estBatches} batched call${estBatches === 1 ? '' : 's'} (${canUsePaidModels ? `~$${estLowCost.toFixed(2)}` : '$0 free tier'})`
                : 'Low-spend tiered enrichment'}
            </span>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-xl border border-[#1F4A33] bg-[#10261B]/60 px-3 py-2.5 text-xs">
              <div className="font-semibold text-[#8EE6B6]">Stage 1 · Direct Website Fetch ($0)</div>
              <p className="m-0 mt-0.5 text-[11px] text-[#A7ADB8]">
                Always on — fetches supplied website links + scrapes public emails &amp; social links for free.
              </p>
            </div>
            <div className="rounded-xl border border-[#1F4A33] bg-[#10261B]/60 px-3 py-2.5 text-xs">
              <div className="font-semibold text-[#8EE6B6]">Stage 2 · Batched Fit Analysis (1–10)</div>
              <p className="m-0 mt-0.5 text-[11px] text-[#A7ADB8]">
                Always on — rates all leads (1–10) in cheap batches of 10 and categorizes High fit, Medium fit, Low fit, or Needs deeper research.
              </p>
            </div>
          </div>

          {/* Stage 3 Toggle (Unchecked by default) */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#22262E] bg-[#141720] px-3.5 py-2.5">
            <label className="flex cursor-pointer items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                checked={autoFindEmails}
                onChange={(e) => setAutoFindEmails(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[#5ED3DF]"
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-semibold text-[#F1F2F4]">
                  Stage 3 · Auto-search missing emails (optional)
                </span>
                <span className="text-[11px] text-[#8A909C]">
                  Runs 1 lightweight search only on high-fit leads still missing an email after Stage 1.
                </span>
              </span>
            </label>
            {autoFindEmails && (
              <label className="flex items-center gap-1.5 text-xs text-[#C9CDD4]">
                <span>Min Rating ≥</span>
                <input
                  type="number"
                  min={7}
                  max={10}
                  value={autoEmailMinFit}
                  onChange={(e) => setAutoEmailMinFit(Math.max(7, Math.min(10, Number(e.target.value) || 7)))}
                  className="w-14 rounded-lg border border-[#2A2F39] bg-[#0E1014] px-2 py-1 text-center text-xs text-[#F1F2F4]"
                />
                <span className="text-[11px] text-[#8A909C]">/10</span>
              </label>
            )}
          </div>

          {/* Stage 4 Toggle (Unchecked by default — strictly requires admin-approved paid model access) */}
          <div
            className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${
              canUsePaidModels
                ? 'border-[#22262E] bg-[#141720]'
                : 'border-[#3A311E] bg-[#141317] opacity-80'
            }`}
          >
            <label
              className={`flex items-start gap-2.5 text-xs ${
                canUsePaidModels ? 'cursor-pointer' : 'cursor-not-allowed'
              }`}
            >
              <input
                type="checkbox"
                checked={canUsePaidModels ? autoDeepResearch : false}
                disabled={!canUsePaidModels}
                onChange={(e) => {
                  if (!canUsePaidModels) return;
                  setAutoDeepResearch(e.target.checked);
                }}
                className="mt-0.5 h-4 w-4 accent-[#5ED3DF] disabled:cursor-not-allowed"
              />
              <span className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2 font-semibold text-[#F1F2F4]">
                  <span>Stage 4 · Research promising leads needing more info (optional)</span>
                  {!canUsePaidModels && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-[#4A3B17] bg-[#231D10] px-2 py-0.5 text-[10px] font-semibold text-[#F2C36B]">
                      <Icon name="lock" size={10} /> Paid models only · Admin approval required
                    </span>
                  )}
                </span>
                <span className="text-[11px] text-[#8A909C]">
                  {canUsePaidModels
                    ? 'Only researches high-potential leads (or ones similar to top-fit leads) that need a bit more verified detail to stamp their quality — skips already-detailed leads and low-fit leads.'
                    : 'Requires admin-approved paid model access. Ask your system admin to enable paid models for your account to unlock deeper research.'}
                </span>
              </span>
            </label>
            {canUsePaidModels && autoDeepResearch && (
              <label className="flex items-center gap-1.5 text-xs text-[#C9CDD4]">
                <span>Min Rating ≥</span>
                <input
                  type="number"
                  min={7}
                  max={10}
                  value={autoDeepResearchMinFit}
                  onChange={(e) =>
                    setAutoDeepResearchMinFit(Math.max(7, Math.min(10, Number(e.target.value) || 7)))
                  }
                  className="w-14 rounded-lg border border-[#2A2F39] bg-[#0E1014] px-2 py-1 text-center text-xs text-[#F1F2F4]"
                />
                <span className="text-[11px] text-[#8A909C]">/10</span>
              </label>
            )}
          </div>
        </div>
        )}

        {running && (
          <p className="m-0 rounded-xl border border-[#2E6B75] bg-[#12313A] px-3.5 py-2.5 text-xs text-[#B5D9DE]">
            A research or import run is already in progress. Wait for it to finish before starting another.
          </p>
        )}

        {localError && (
          <p className="m-0 rounded-xl border border-[#5A2D29] bg-[#2A1715] px-3.5 py-2.5 text-xs text-[#F7B1AA]">
            {localError}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5 border-t border-[#2A2F39] px-7 pb-6 pt-4">
        <span className="flex min-w-[200px] flex-1 items-center gap-1.5 text-xs text-[#8A909C]">
          <Icon name="check" size={14} className="text-[#8EE6B6]" />
          {inputMode === 'json'
            ? 'Direct database restore — $0 AI cost, exact statuses and categories preserved.'
            : 'CSV emails & links are preserved and ready for outreach immediately.'}
        </span>
        <button type="button" onClick={closeImportLeads} className={`${btnSecondary} h-[44px]`}>
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={
            (inputMode !== 'json' && !selectedTarget) ||
            running ||
            submitting ||
            isGuest ||
            leadsToProcess === 0
          }
          className={`${btnPrimary} h-[44px]`}
        >
          <Icon name="upload" size={15} stroke={2.2} />
          {submitting
            ? inputMode === 'json'
              ? 'Importing leads…'
              : 'Starting import…'
            : inputMode === 'json'
              ? `Restore ${leadsToProcess > 0 ? leadsToProcess : ''} Lead${leadsToProcess === 1 ? '' : 's'} ($0)`
              : `Import & Analyze ${leadsToProcess > 0 ? leadsToProcess : ''} Lead${leadsToProcess === 1 ? '' : 's'}`}
        </button>
      </div>
    </Dialog>
  );
}
