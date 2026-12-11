import { z } from 'zod';

export const MAX_IMPORT_LEADS = 200;

export const IMPORT_FIELD_KEYS = [
  'name',
  'organisation',
  'role',
  'email',
  'website',
  'linkedin',
  'social',
  'country',
  'location',
  'notes',
  'entity_kind',
] as const;

export type ImportFieldKey = (typeof IMPORT_FIELD_KEYS)[number];
export type ImportColumnMapping = Partial<Record<ImportFieldKey, number>>;

export interface ParsedImportTable {
  headers: string[];
  rows: string[][];
  hasHeaderRow: boolean;
  delimiter: ',' | '\t' | ';' | '|';
}

export const ImportedLeadInputSchema = z.object({
  name: z.string().trim().min(1).max(240),
  entity_kind: z.enum(['person', 'organisation', 'unknown']).optional().default('unknown'),
  organisation: z.string().trim().max(240).optional(),
  role: z.string().trim().max(240).optional(),
  email: z.string().trim().max(320).optional(),
  website: z.string().trim().max(1_000).optional(),
  linkedin: z.string().trim().max(1_000).optional(),
  social_urls: z.array(z.string().trim().max(1_000)).max(8).optional(),
  country: z.string().trim().max(120).optional(),
  location: z.string().trim().max(240).optional(),
  notes: z.string().trim().max(4_000).optional(),
});

export type ImportedLeadInput = z.infer<typeof ImportedLeadInputSchema>;

const EMAIL_REGEX = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;
const URL_REGEX = /\bhttps?:\/\/[^\s"'<>()]+/gi;

const HEADER_PATTERNS: Record<ImportFieldKey, RegExp[]> = {
  name: [
    /^(full\s*)?name$/i,
    /^lead(\s*name)?$/i,
    /^prospect(\s*name)?$/i,
    /^contact(\s*name)?$/i,
    /^person$/i,
    /^author$/i,
    /^brand$/i,
  ],
  organisation: [
    /^organi[sz]ation$/i,
    /^company(\s*name)?$/i,
    /^firm$/i,
    /^business$/i,
    /^press$/i,
    /^publisher$/i,
    /^agency$/i,
    /^studio$/i,
    /^institution$/i,
    /^account$/i,
  ],
  role: [
    /^role$/i,
    /^(job\s*)?title$/i,
    /^position$/i,
    /^headline$/i,
    /^department$/i,
  ],
  email: [
    /^e-?mail(\s*address)?$/i,
    /^contact\s*e-?mail$/i,
    /^work\s*e-?mail$/i,
  ],
  website: [
    /^web(site)?(\s*url)?$/i,
    /^url$/i,
    /^site$/i,
    /^domain$/i,
    /^homepage$/i,
    /^link$/i,
    /^portfolio$/i,
  ],
  linkedin: [
    /^linkedin(\s*(url|profile|link))?$/i,
    /^li\s*url$/i,
  ],
  social: [
    /^social(\s*(url|link|profile|handle))?$/i,
    /^instagram(\s*(url|handle))?$/i,
    /^twitter(\s*(url|handle))?$/i,
    /^x(\s*(url|handle))?$/i,
    /^facebook(\s*url)?$/i,
    /^tiktok(\s*url)?$/i,
    /^youtube(\s*url)?$/i,
    /^substack(\s*url)?$/i,
  ],
  country: [/^country$/i, /^region$/i, /^nation$/i],
  location: [/^location$/i, /^city$/i, /^address$/i, /^based\s*in$/i, /^hq$/i],
  notes: [
    /^notes?$/i,
    /^description$/i,
    /^summary$/i,
    /^bio$/i,
    /^about$/i,
    /^info$/i,
    /^details?$/i,
    /^context$/i,
    /^comments?$/i,
    /^tags?$/i,
    /^category$/i,
  ],
  entity_kind: [/^(entity[_\s]*)?type$/i, /^entity[_\s]*kind$/i, /^kind$/i],
};

function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

function detectDelimiter(text: string): ',' | '\t' | ';' | '|' {
  const sampleLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 5);
  if (!sampleLines.length) return ',';
  const candidates: Array<',' | '\t' | ';' | '|'> = ['\t', ',', ';', '|'];
  let best: ',' | '\t' | ';' | '|' = ',';
  let bestScore = 0;
  for (const delim of candidates) {
    const counts = sampleLines.map((line) => {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === delim && !inQuotes) count += 1;
      }
      return count;
    });
    const minCount = Math.min(...counts);
    const total = counts.reduce((sum, n) => sum + n, 0);
    if (total === 0) continue;
    // Prefer consistent delimiters across rows (especially tabs from spreadsheet pastes)
    const consistencyBonus = minCount > 0 ? 10 : 0;
    const tabBonus = delim === '\t' && minCount > 0 ? 5 : 0;
    const score = total + consistencyBonus + tabBonus;
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

/**
 * RFC-4180 aware parser for CSV/TSV/delimited text.
 */
function parseDelimitedRows(raw: string, delimiter: string): string[][] {
  const text = stripBom(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((value) => value.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((value) => value.length > 0)) {
    rows.push(row);
  }
  return rows;
}

function looksLikeHeaderRow(row: string[]): boolean {
  if (!row.length) return false;
  let matchCount = 0;
  for (const cell of row) {
    const trimmed = cell.trim();
    if (!trimmed || trimmed.length > 50) continue;
    if (trimmed.includes('@') || /^https?:\/\//i.test(trimmed)) return false;
    const matched = IMPORT_FIELD_KEYS.some((key) =>
      HEADER_PATTERNS[key].some((pattern) => pattern.test(trimmed)),
    );
    if (matched) matchCount += 1;
  }
  return matchCount >= 1;
}

/**
 * Parses uploaded CSV content or pasted spreadsheet/plain-text lead lists.
 */
export function parseLeadImportText(rawText: string): ParsedImportTable {
  const trimmed = stripBom(rawText).trim();
  if (!trimmed) {
    return { headers: [], rows: [], hasHeaderRow: false, delimiter: ',' };
  }

  const delimiter = detectDelimiter(trimmed);
  const allRows = parseDelimitedRows(trimmed, delimiter);
  if (!allRows.length) {
    return { headers: [], rows: [], hasHeaderRow: false, delimiter };
  }

  const maxCols = allRows.reduce((max, row) => Math.max(max, row.length), 1);
  const padded = allRows.map((row) =>
    row.length < maxCols ? [...row, ...Array(maxCols - row.length).fill('')] : row,
  );

  const hasHeaderRow = padded.length > 1 && looksLikeHeaderRow(padded[0]);
  const headers = hasHeaderRow
    ? padded[0].map((h, idx) => h.trim() || `Column ${idx + 1}`)
    : Array.from({ length: maxCols }, (_, idx) => `Column ${idx + 1}`);
  const rows = hasHeaderRow ? padded.slice(1) : padded;

  return { headers, rows, hasHeaderRow, delimiter };
}

function inferColumnMappingFromData(rows: string[][], colCount: number): ImportColumnMapping {
  const mapping: ImportColumnMapping = {};
  const sample = rows.slice(0, 15);
  const used = new Set<number>();

  for (let col = 0; col < colCount; col++) {
    const values = sample.map((row) => (row[col] ?? '').trim()).filter(Boolean);
    if (!values.length) continue;

    const emailHits = values.filter((v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(v)).length;
    const linkedinHits = values.filter((v) => /linkedin\.com\//i.test(v)).length;
    const urlHits = values.filter((v) =>
      /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/|$)/i.test(v) && !v.includes('@'),
    ).length;

    if (!mapping.email && emailHits / values.length >= 0.5) {
      mapping.email = col;
      used.add(col);
    } else if (!mapping.linkedin && linkedinHits / values.length >= 0.5) {
      mapping.linkedin = col;
      used.add(col);
    } else if (!mapping.website && urlHits / values.length >= 0.5) {
      mapping.website = col;
      used.add(col);
    }
  }

  // First unused column is usually Name (or Organisation)
  for (let col = 0; col < colCount; col++) {
    if (!used.has(col)) {
      mapping.name = col;
      used.add(col);
      break;
    }
  }
  // Second unused column is often Organisation or Notes
  for (let col = 0; col < colCount; col++) {
    if (!used.has(col)) {
      const avgLen =
        sample.reduce((sum, r) => sum + (r[col]?.length ?? 0), 0) / Math.max(1, sample.length);
      if (avgLen > 60) mapping.notes = col;
      else mapping.organisation = col;
      used.add(col);
      break;
    }
  }
  return mapping;
}

/**
 * Auto-detects column mapping from headers, falling back to value-based inference.
 */
export function autoMapImportColumns(table: ParsedImportTable): ImportColumnMapping {
  if (!table.headers.length) return {};
  if (!table.hasHeaderRow) {
    return inferColumnMappingFromData(table.rows, table.headers.length);
  }

  const mapping: ImportColumnMapping = {};
  const usedCols = new Set<number>();

  // Match headers in priority order
  for (const field of IMPORT_FIELD_KEYS) {
    const patterns = HEADER_PATTERNS[field];
    const idx = table.headers.findIndex(
      (header, colIdx) => !usedCols.has(colIdx) && patterns.some((re) => re.test(header.trim())),
    );
    if (idx !== -1) {
      mapping[field] = idx;
      usedCols.add(idx);
    }
  }

  // If "First Name" + "Last Name" exist without "Name", map First Name as name (we'll combine in normalize)
  if (mapping.name === undefined) {
    const firstIdx = table.headers.findIndex(
      (h, idx) => !usedCols.has(idx) && /^first\s*name$/i.test(h.trim()),
    );
    if (firstIdx !== -1) {
      mapping.name = firstIdx;
      usedCols.add(firstIdx);
    }
  }

  // If there is no `name` column but there IS an `organisation` column, use organisation as primary name
  if (mapping.name === undefined && mapping.organisation !== undefined) {
    mapping.name = mapping.organisation;
  }

  // Fallback inference if headers were unrecognizable
  if (mapping.name === undefined) {
    const inferred = inferColumnMappingFromData(table.rows, table.headers.length);
    for (const [key, val] of Object.entries(inferred) as Array<[ImportFieldKey, number]>) {
      if (mapping[key] === undefined && !usedCols.has(val)) {
        mapping[key] = val;
        usedCols.add(val);
      }
    }
  }

  return mapping;
}

export function normalizeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/[),.;]+$/, '');
  if (!trimmed || trimmed.includes(' ') || trimmed.includes('@')) return undefined;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^([a-z0-9-]+\.)+[a-z]{2,}(\/.*)?$/i.test(trimmed)
      ? `https://${trimmed}`
      : '';
  if (!withScheme) return undefined;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeEmail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = raw.match(EMAIL_REGEX);
  if (!match?.[0]) return undefined;
  return match[0].trim().toLowerCase();
}

function isSocialDomain(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return [
      'linkedin.com',
      'instagram.com',
      'facebook.com',
      'x.com',
      'twitter.com',
      'tiktok.com',
      'youtube.com',
      'threads.net',
      'bsky.app',
      'substack.com',
      'medium.com',
      'goodreads.com',
    ].some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function normalizeEntityKind(raw: string | undefined): 'person' | 'organisation' | 'unknown' {
  if (!raw) return 'unknown';
  const lower = raw.trim().toLowerCase();
  if (/^(person|individual|author|poet|writer|founder|creator|human)$/.test(lower)) {
    return 'person';
  }
  if (/^(org|organisation|organization|company|business|brand|press|publisher|agency|foundation|trust)$/.test(lower)) {
    return 'organisation';
  }
  return 'unknown';
}

/**
 * Converts parsed table rows + column mapping into normalized ImportedLeadInput records,
 * automatically extracting emails/URLs from notes and preserving unmapped columns as context.
 */
export function normalizeImportedLeadRows(
  table: ParsedImportTable,
  mapping: ImportColumnMapping,
  maxLeads = MAX_IMPORT_LEADS,
): ImportedLeadInput[] {
  const mappedIndices = new Set<number>(
    Object.values(mapping).filter((idx): idx is number => typeof idx === 'number' && idx >= 0),
  );

  // Detect optional "Last Name" column when "Name" is mapped to "First Name"
  const lastNameIdx =
    mapping.name !== undefined && /^first\s*name$/i.test(table.headers[mapping.name] ?? '')
      ? table.headers.findIndex((h) => /^last\s*name$/i.test(h.trim()))
      : -1;
  if (lastNameIdx >= 0) mappedIndices.add(lastNameIdx);

  const results: ImportedLeadInput[] = [];
  const seenKeys = new Set<string>();

  for (const row of table.rows) {
    if (results.length >= maxLeads) break;
    const cell = (key: ImportFieldKey): string | undefined => {
      const idx = mapping[key];
      if (idx === undefined || idx < 0 || idx >= row.length) return undefined;
      const val = row[idx]?.trim();
      return val ? val : undefined;
    };

    const rawName = cell('name');
    const lastName = lastNameIdx >= 0 ? row[lastNameIdx]?.trim() : undefined;
    const combinedName = [rawName, lastName].filter(Boolean).join(' ').trim();
    const organisation = cell('organisation');
    const role = cell('role');
    let email = normalizeEmail(cell('email'));
    let website = normalizeHttpUrl(cell('website'));
    let linkedin = normalizeHttpUrl(cell('linkedin'));
    const socialUrls: string[] = [];
    const socialCell = normalizeHttpUrl(cell('social'));
    if (socialCell) {
      if (/linkedin\.com\//i.test(socialCell) && !linkedin) linkedin = socialCell;
      else socialUrls.push(socialCell);
    }

    // If `website` is actually a LinkedIn or social URL, classify it cleanly
    if (website && /linkedin\.com\//i.test(website)) {
      if (!linkedin) linkedin = website;
      website = undefined;
    } else if (website && isSocialDomain(website)) {
      socialUrls.push(website);
      website = undefined;
    }

    const country = cell('country');
    const location = cell('location');
    const entityKind = normalizeEntityKind(cell('entity_kind'));

    // Collect notes + any unmapped columns that carry useful info
    const noteParts: string[] = [];
    const baseNotes = cell('notes');
    if (baseNotes) noteParts.push(baseNotes);

    for (let idx = 0; idx < row.length; idx++) {
      if (mappedIndices.has(idx)) continue;
      const val = row[idx]?.trim();
      if (!val) continue;
      const header = table.headers[idx] || `Field ${idx + 1}`;
      // Opportunistically capture emails or links from unmapped columns too
      if (!email) {
        const foundEmail = normalizeEmail(val);
        if (foundEmail) email = foundEmail;
      }
      const foundUrl = normalizeHttpUrl(val);
      if (foundUrl) {
        if (/linkedin\.com\//i.test(foundUrl) && !linkedin) linkedin = foundUrl;
        else if (isSocialDomain(foundUrl)) socialUrls.push(foundUrl);
        else if (!website) website = foundUrl;
      }
      noteParts.push(`${header}: ${val}`);
    }

    const joinedNotes = noteParts.join(' | ').trim().slice(0, 4_000) || undefined;

    // Extract any emails/URLs buried in notes
    if (joinedNotes) {
      if (!email) {
        const match = joinedNotes.match(EMAIL_REGEX);
        if (match?.[0]) email = match[0].toLowerCase();
      }
      const urlsInNotes = joinedNotes.match(URL_REGEX) ?? [];
      for (const rawUrl of urlsInNotes) {
        const norm = normalizeHttpUrl(rawUrl);
        if (!norm) continue;
        if (/linkedin\.com\//i.test(norm)) {
          if (!linkedin) linkedin = norm;
        } else if (isSocialDomain(norm)) {
          socialUrls.push(norm);
        } else if (!website) {
          website = norm;
        }
      }
    }

    const name =
      combinedName ||
      organisation ||
      (website ? new URL(website).hostname.replace(/^www\./, '') : '') ||
      (email ? email.split('@')[0] : '');
    if (!name.trim()) continue;

    // Deduplicate within the uploaded file itself
    const dedupKey = email
      ? `email:${email}`
      : website
        ? `url:${website.toLowerCase()}`
        : `name:${name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const dedupedSocials = [...new Set(socialUrls)].slice(0, 8);
    const parsed = ImportedLeadInputSchema.safeParse({
      name: name.slice(0, 240),
      entity_kind: entityKind,
      organisation: organisation && organisation !== name ? organisation.slice(0, 240) : undefined,
      role: role?.slice(0, 240),
      email,
      website,
      linkedin,
      social_urls: dedupedSocials.length ? dedupedSocials : undefined,
      country: country?.slice(0, 120),
      location: location?.slice(0, 240),
      notes: joinedNotes,
    });
    if (parsed.success) {
      results.push(parsed.data);
    }
  }

  return results;
}
