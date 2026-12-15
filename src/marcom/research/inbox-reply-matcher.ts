import type { ResearchEntry } from '@/marcom/schemas/research-record';
import { resolveLeadStatus, type LeadStatus } from './status';

export type ReplyMatchConfidence = 'high' | 'medium';

export interface ReplyMatchCandidate {
  projectId: string;
  projectName: string;
  recordId: string;
  prospectName: string;
  organisation: string | null;
  email: string | null;
  currentStatus: LeadStatus;
  alreadyEngagedOrQualified: boolean;
  isQualified: boolean;
  matchedQuery: string;
  matchReason: string;
  confidence: ReplyMatchConfidence;
}

export interface ProjectResearchGroup {
  projectId: string;
  projectName: string;
  entries: ResearchEntry[];
}

export interface ReplyMatchSummary {
  queries: string[];
  matchedQueries: string[];
  unmatchedQueries: string[];
  matches: ReplyMatchCandidate[];
  scannedProjectsCount: number;
  scannedLeadsCount: number;
}

const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

const FREE_OR_GENERIC_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'live.co.uk',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'btinternet.com',
  'sky.com',
  'virginmedia.com',
  'talktalk.net',
  'gmx.com',
  'mail.com',
  'zoho.com',
  'fastmail.com',
  'linkedin.com',
  'instagram.com',
  'facebook.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'tiktok.com',
  'threads.net',
  'bsky.app',
  'goodreads.com',
  'amazon.com',
  'amazon.co.uk',
  'wikipedia.org',
  'linktr.ee',
  'substack.com',
  'medium.com',
  'wordpress.com',
  'blogspot.com',
  'wixsite.com',
  'squarespace.com',
  'tumblr.com',
  'patreon.com',
  'eventbrite.com',
  'eventbrite.co.uk',
  'etsy.com',
  'pinterest.com',
  'github.com',
  'notion.so',
  'notion.site',
  'google.com',
]);

const GENERIC_SINGLE_TOKENS = new Set([
  'support',
  'info',
  'information',
  'enquiries',
  'enquiry',
  'inquiries',
  'inquiry',
  'contact',
  'admin',
  'sales',
  'hello',
  'team',
  'marketing',
  'communications',
  'communication',
  'customer',
  'customers',
  'service',
  'services',
  'press',
  'publishing',
  'publisher',
  'publishers',
  'books',
  'book',
  'poetry',
  'poet',
  'poets',
  'author',
  'authors',
  'writer',
  'writers',
  'writing',
  'arts',
  'council',
  'house',
  'group',
  'company',
  'academy',
  'trust',
  'foundation',
  'agency',
  'studio',
  'media',
  'creative',
  'literary',
  'literature',
  'independent',
  'international',
  'national',
  'british',
  'royal',
  'london',
  'england',
  'scotland',
  'wales',
  'ireland',
  'uk',
  'usa',
  'news',
  'newsletter',
  'noreply',
  'request',
  'ticket',
  'office',
  'mail',
  'email',
  'partner',
  'partners',
  'partnership',
  'partnerships',
  'sponsor',
  'sponsors',
  'sponsorship',
  'prize',
  'award',
  'awards',
  'grant',
  'grants',
  'fund',
  'funding',
  'limited',
  'ltd',
  'inc',
  'llc',
  'plc',
  'corp',
  'corporation',
  'organisation',
  'organization',
  'society',
  'association',
  'alliance',
  'network',
  'community',
  'world',
  'global',
  'digital',
  'online',
  'direct',
  'store',
  'shop',
  'festival',
  'centre',
  'center',
  'project',
  'projects',
]);

const TRAILING_NOISE_WORDS = new Set([
  'ltd',
  'limited',
  'inc',
  'llc',
  'plc',
  'corp',
  'corporation',
  'co',
  'uk',
  'us',
  'usa',
  'support',
  'info',
  'enquiries',
  'enquiry',
  'team',
  'help',
  'service',
  'services',
  'customer',
]);

function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripTrailingNoise(normalized: string): string {
  const words = normalized.split(' ').filter(Boolean);
  while (words.length > 1 && TRAILING_NOISE_WORDS.has(words[words.length - 1]!)) {
    words.pop();
  }
  return words.join(' ');
}

function extractDomainFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const host = new URL(withScheme).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !host.includes('.') || FREE_OR_GENERIC_DOMAINS.has(host)) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

function extractDomainFromEmail(email: string): string | null {
  const parts = email.toLowerCase().trim().split('@');
  if (parts.length !== 2) return null;
  const domain = parts[1]!.replace(/^www\./, '');
  if (!domain || !domain.includes('.') || FREE_OR_GENERIC_DOMAINS.has(domain)) {
    return null;
  }
  return domain;
}

function isWholeWordSubphrase(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  return ` ${haystack} `.includes(` ${needle} `);
}

export function parseReplyQueries(rawInput: string): string[] {
  const lines = rawInput
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^[-*•\d.)\]]+\s*/, '')
        .trim(),
    )
    .filter(Boolean);

  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of lines) {
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(line);
  }
  return result;
}

interface ParsedQuery {
  raw: string;
  emails: string[];
  domains: string[];
  phrases: string[];
  shortAcronyms: string[];
}

function parseSingleQuery(raw: string): ParsedQuery {
  const emails = new Set<string>();
  const domains = new Set<string>();
  const phrases = new Set<string>();
  const shortAcronyms = new Set<string>();

  const emailMatches = raw.match(EMAIL_PATTERN) ?? [];
  for (const match of emailMatches) {
    const lower = match.toLowerCase().trim();
    emails.add(lower);
    const domain = extractDomainFromEmail(lower);
    if (domain) domains.add(domain);
  }

  // Strip emails & angle-bracket wrappers to inspect the remaining text segments
  const withoutEmails = raw
    .replace(EMAIL_PATTERN, ' ')
    .replace(/[<>]/g, ' ')
    .trim();

  // Check if the user pasted a bare domain like "thedaydreamacademy.com"
  const bareDomainCandidate = withoutEmails.trim();
  if (/^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(bareDomainCandidate)) {
    const domain = extractDomainFromUrl(bareDomainCandidate);
    if (domain) domains.add(domain);
  }

  // Extract parenthetical segments like "(PLS)" or "(ALLi)" or "(Egmont)"
  const parenSegments: string[] = [];
  const withoutParens = withoutEmails.replace(/\(([^)]+)\)/g, (_m, inner: string) => {
    parenSegments.push(inner.trim());
    return ' ';
  });

  const rawSegments = [
    ...withoutParens.split(/\s*(?:\/|\||;|\s+—\s+|\s+–\s+|\s+-\s+)\s*/),
    ...parenSegments,
  ]
    .map((segment) => segment.trim())
    .filter(Boolean);

  for (const segment of rawSegments) {
    // Detect "Last, First" person format (e.g. "Ponting, Liz" -> "Liz Ponting")
    const commaMatch = segment.match(/^([A-Za-zÀ-ÿ'-]+),\s*([A-Za-zÀ-ÿ'-]+(?:\s+[A-Za-zÀ-ÿ'-]+)?)$/);
    if (commaMatch) {
      const reversed = normalizeText(`${commaMatch[2]} ${commaMatch[1]}`);
      if (reversed) phrases.add(reversed);
    }

    // Preserve explicit acronyms like PLS or ALLi (2-5 chars, at least 2 uppercase letters)
    const trimmedSeg = segment.trim();
    const uppercaseLetters = (trimmedSeg.match(/[A-Z]/g) ?? []).length;
    if (
      /^[A-Za-z]{2,5}$/.test(trimmedSeg) &&
      uppercaseLetters >= 2 &&
      !GENERIC_SINGLE_TOKENS.has(trimmedSeg.toLowerCase())
    ) {
      shortAcronyms.add(trimmedSeg.toLowerCase());
    }

    const norm = normalizeText(segment);
    if (!norm) continue;
    phrases.add(norm);

    const stripped = stripTrailingNoise(norm);
    if (stripped && stripped !== norm && stripped.length >= 4) {
      phrases.add(stripped);
    }
  }

  return {
    raw,
    emails: [...emails],
    domains: [...domains],
    phrases: [...phrases],
    shortAcronyms: [...shortAcronyms],
  };
}

interface IndexedProspect {
  projectId: string;
  projectName: string;
  entry: ResearchEntry;
  prospectName: string;
  organisation: string | null;
  primaryEmail: string | null;
  emails: Set<string>;
  domains: Set<string>;
  nameCandidates: Array<{ label: string; normalized: string; stripped: string }>;
}

function indexProspect(
  projectId: string,
  projectName: string,
  entry: ResearchEntry,
): IndexedProspect {
  const emails = new Set<string>();
  const domains = new Set<string>();
  let primaryEmail: string | null = null;

  for (const contact of entry.record.public_contact ?? []) {
    if (contact.kind === 'email' && contact.value) {
      const lower = contact.value.trim().toLowerCase();
      emails.add(lower);
      if (!primaryEmail) primaryEmail = lower;
      const domain = extractDomainFromEmail(lower);
      if (domain) domains.add(domain);
    }
  }

  for (const kc of entry.record.key_contacts ?? []) {
    if (kc.email) {
      const lower = kc.email.trim().toLowerCase();
      emails.add(lower);
      if (!primaryEmail) primaryEmail = lower;
      const domain = extractDomainFromEmail(lower);
      if (domain) domains.add(domain);
    }
  }

  if (entry.seed.notes) {
    for (const found of entry.seed.notes.match(EMAIL_PATTERN) ?? []) {
      const lower = found.trim().toLowerCase();
      emails.add(lower);
      if (!primaryEmail) primaryEmail = lower;
      const domain = extractDomainFromEmail(lower);
      if (domain) domains.add(domain);
    }
  }

  for (const site of entry.record.websites ?? []) {
    const domain = extractDomainFromUrl(site.url);
    if (domain) domains.add(domain);
  }
  if (entry.seed.website) {
    const domain = extractDomainFromUrl(entry.seed.website);
    if (domain) domains.add(domain);
  }

  const rawNames: Array<{ label: string; value: string | null | undefined }> = [
    { label: 'name', value: entry.record.identity.name },
    { label: 'seed name', value: entry.seed.name },
    { label: 'organisation', value: entry.record.organisation },
    { label: 'seed organisation', value: entry.seed.organisation },
    ...(entry.record.key_contacts ?? []).map((kc) => ({
      label: 'key contact',
      value: kc.name,
    })),
  ];

  const seenNorm = new Set<string>();
  const nameCandidates: Array<{ label: string; normalized: string; stripped: string }> = [];
  for (const item of rawNames) {
    if (!item.value) continue;
    const normalized = normalizeText(item.value);
    if (!normalized || seenNorm.has(normalized)) continue;
    seenNorm.add(normalized);
    nameCandidates.push({
      label: item.label,
      normalized,
      stripped: stripTrailingNoise(normalized),
    });
  }

  const prospectName =
    entry.record.identity.name?.trim() || entry.seed.name?.trim() || 'Unnamed prospect';
  const organisation =
    entry.record.organisation?.trim() || entry.seed.organisation?.trim() || null;

  return {
    projectId,
    projectName,
    entry,
    prospectName,
    organisation,
    primaryEmail,
    emails,
    domains,
    nameCandidates,
  };
}

function evaluateMatch(
  query: ParsedQuery,
  prospect: IndexedProspect,
): { reason: string; confidence: ReplyMatchConfidence; score: number } | null {
  // 1. Exact email address match
  for (const email of query.emails) {
    if (prospect.emails.has(email)) {
      return { reason: `Email match (${email})`, confidence: 'high', score: 100 };
    }
  }

  // 2. Exact corporate/custom domain match
  for (const domain of query.domains) {
    if (prospect.domains.has(domain)) {
      return { reason: `Domain match (${domain})`, confidence: 'high', score: 92 };
    }
  }

  // 3. Exact normalized name / organisation match
  for (const phrase of query.phrases) {
    const words = phrase.split(' ').filter(Boolean);
    if (words.length === 1 && GENERIC_SINGLE_TOKENS.has(words[0]!)) {
      continue;
    }
    for (const candidate of prospect.nameCandidates) {
      if (candidate.normalized === phrase || (candidate.stripped && candidate.stripped === phrase)) {
        return {
          reason: `Exact ${candidate.label} match`,
          confidence: 'high',
          score: 90,
        };
      }
    }
  }

  // 4. Explicit acronym match (e.g. "PLS" in "Publishers' Licensing Services (PLS)", "ALLi" in "Alliance of Independent Authors (ALLi)")
  for (const acronym of query.shortAcronyms) {
    for (const candidate of prospect.nameCandidates) {
      if (isWholeWordSubphrase(candidate.normalized, acronym)) {
        return {
          reason: `Acronym match (${acronym.toUpperCase()})`,
          confidence: 'high',
          score: 84,
        };
      }
    }
  }

  // 5. Specific whole-word phrase containment (multi-word phrase OR distinctive single brand token)
  let bestPhraseMatch: { reason: string; confidence: ReplyMatchConfidence; score: number } | null =
    null;

  for (const phrase of query.phrases) {
    const words = phrase.split(' ').filter(Boolean);
    const meaningfulWords = words.filter((w) => !GENERIC_SINGLE_TOKENS.has(w) && w.length >= 2);
    if (meaningfulWords.length === 0) continue;

    // Single-word containment requires a distinctive brand token (>= 5 chars, not generic)
    const isSingleWord = words.length === 1;
    if (isSingleWord && words[0]!.length < 5) continue;

    for (const candidate of prospect.nameCandidates) {
      const candidateWords = candidate.normalized.split(' ').filter(Boolean);
      const candidateMeaningful = candidateWords.filter(
        (w) => !GENERIC_SINGLE_TOKENS.has(w) && w.length >= 2,
      );

      // Query phrase appears inside prospect's name/org (e.g. "Penguin" in "Penguin Random House UK",
      // "Egmont" in "Story House Egmont", "Hay House" in "Hay House UK", "Usborne" in "Usborne Publishing")
      if (isWholeWordSubphrase(candidate.normalized, phrase)) {
        const nextScore = isSingleWord ? 72 : 82;
        if (!bestPhraseMatch || nextScore > bestPhraseMatch.score) {
          bestPhraseMatch = {
            reason: `Matched ${candidate.label} ("${phrase}")`,
            confidence: isSingleWord ? 'medium' : 'high',
            score: nextScore,
          };
        }
        continue;
      }

      // Prospect's full name/org appears inside the query phrase (e.g. prospect "Blurb" vs query "Blurb Support",
      // prospect "Egmont" vs query "Story House Egmont")
      const candidateCore = candidate.stripped || candidate.normalized;
      const coreWords = candidateCore.split(' ').filter(Boolean);
      const coreDistinctive =
        (coreWords.length >= 2 && candidateMeaningful.length >= 1) ||
        (coreWords.length === 1 &&
          coreWords[0]!.length >= 5 &&
          !GENERIC_SINGLE_TOKENS.has(coreWords[0]!));

      if (coreDistinctive && isWholeWordSubphrase(phrase, candidateCore)) {
        const nextScore = coreWords.length >= 2 ? 80 : 70;
        if (!bestPhraseMatch || nextScore > bestPhraseMatch.score) {
          bestPhraseMatch = {
            reason: `Matched ${candidate.label} ("${candidateCore}")`,
            confidence: coreWords.length >= 2 ? 'high' : 'medium',
            score: nextScore,
          };
        }
      }
    }
  }

  return bestPhraseMatch;
}

export function matchInboxRepliesAcrossProjects(
  rawQueries: string[],
  projectGroups: ProjectResearchGroup[],
): ReplyMatchSummary {
  const parsedQueries = rawQueries
    .map((q) => q.trim())
    .filter(Boolean)
    .map(parseSingleQuery);

  const indexedProspects: IndexedProspect[] = [];
  for (const group of projectGroups) {
    for (const entry of group.entries) {
      indexedProspects.push(indexProspect(group.projectId, group.projectName, entry));
    }
  }

  const matchedQuerySet = new Set<string>();
  const bestByRecordKey = new Map<
    string,
    { candidate: ReplyMatchCandidate; score: number }
  >();

  for (const query of parsedQueries) {
    for (const prospect of indexedProspects) {
      const hit = evaluateMatch(query, prospect);
      if (!hit) continue;

      matchedQuerySet.add(query.raw);
      const key = `${prospect.projectId}::${prospect.entry.record.record_id}`;
      const existing = bestByRecordKey.get(key);
      if (existing && existing.score >= hit.score) continue;

      const currentStatus = resolveLeadStatus(prospect.entry);
      const isQualified = currentStatus === 'qualified';
      const alreadyEngagedOrQualified =
        currentStatus === 'engaged' || currentStatus === 'qualified';

      bestByRecordKey.set(key, {
        score: hit.score,
        candidate: {
          projectId: prospect.projectId,
          projectName: prospect.projectName,
          recordId: prospect.entry.record.record_id,
          prospectName: prospect.prospectName,
          organisation: prospect.organisation,
          email: prospect.primaryEmail,
          currentStatus,
          alreadyEngagedOrQualified,
          isQualified,
          matchedQuery: query.raw,
          matchReason: hit.reason,
          confidence: hit.confidence,
        },
      });
    }
  }

  const matches = [...bestByRecordKey.values()]
    .sort((a, b) => {
      // Un-engaged leads first, then by score descending, then project & name
      if (a.candidate.alreadyEngagedOrQualified !== b.candidate.alreadyEngagedOrQualified) {
        return a.candidate.alreadyEngagedOrQualified ? 1 : -1;
      }
      if (b.score !== a.score) return b.score - a.score;
      const projCmp = a.candidate.projectName.localeCompare(b.candidate.projectName);
      if (projCmp !== 0) return projCmp;
      return a.candidate.prospectName.localeCompare(b.candidate.prospectName);
    })
    .map((item) => item.candidate);

  const queries = parsedQueries.map((q) => q.raw);
  const matchedQueries = queries.filter((q) => matchedQuerySet.has(q));
  const unmatchedQueries = queries.filter((q) => !matchedQuerySet.has(q));

  return {
    queries,
    matchedQueries,
    unmatchedQueries,
    matches,
    scannedProjectsCount: projectGroups.length,
    scannedLeadsCount: indexedProspects.length,
  };
}
