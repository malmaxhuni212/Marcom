import type { StructuredBrief } from '@/marcom/schemas/structured-brief';
import type { ResearchEntry, Source } from '@/marcom/schemas/research-record';
import type { PersonalizationEntry } from '@/marcom/schemas/personalization';
import { formatFitBand } from '@/components/workspace/export-dossier';
import { contactsOf, verificationOf, messageFor } from '@/components/workspace/format';
import { resolveLeadStatus, LEAD_STATUS_CONFIG } from '@/marcom/research/status';

const MAX_RICH_TEXT_LEN = 1950;

const clip = (s: string, max = MAX_RICH_TEXT_LEN) =>
  s.length > max ? `${s.slice(0, max - 3)}...` : s;

/**
 * Splits arbitrarily long text into chunks <= maxLen along paragraph/line/word boundaries
 * so Notion's 2,000-character limit per rich_text segment never truncates copy or throws 400.
 */
export function splitTextChunks(text: string, maxLen = 1850): string[] {
  const cleaned = (text || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxLen);
    if (splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf('\n', maxLen);
    }
    if (splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Notion rejects select option names containing commas or exceeding 100 chars.
 */
export function sanitizeSelectOption(value: string, fallback = 'General'): string {
  const cleaned = (value || '')
    .replace(/,/g, ' ·')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 95 ? cleaned.slice(0, 95).trim() : cleaned;
}

/**
 * Normalizes and validates an HTTP(S) URL for Notion's `{ url }` property and `text.link`.
 */
export function normalizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  if (!/^https?:\/\//i.test(candidate) && /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Normalizes and validates an email address for Notion's `{ email }` property.
 */
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^mailto:/i, '').trim();
  if (!cleaned || cleaned.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Normalizes a phone number string for Notion's `{ phone_number }` property.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^tel:/i, '').trim();
  if (!cleaned || cleaned.length > 80) return null;
  return cleaned;
}

/* ------------------------------------------------------------------ */
/* Notion Block & Rich Text Primitives                                */
/* ------------------------------------------------------------------ */

export function richText(
  content: string,
  annotations?: { bold?: boolean; italic?: boolean; code?: boolean; url?: string | null },
) {
  const validUrl = annotations?.url ? normalizeHttpUrl(annotations.url) : null;
  return {
    type: 'text' as const,
    text: {
      content: clip(content || ''),
      ...(validUrl ? { link: { url: validUrl } } : {}),
    },
    annotations: {
      bold: annotations?.bold ?? false,
      italic: annotations?.italic ?? false,
      code: annotations?.code ?? false,
    },
  };
}

export function heading1(text: string) {
  return {
    object: 'block',
    type: 'heading_1',
    heading_1: {
      rich_text: [richText(text)],
    },
  };
}

export function heading2(text: string) {
  return {
    object: 'block',
    type: 'heading_2',
    heading_2: {
      rich_text: [richText(text)],
    },
  };
}

export function heading3(text: string) {
  return {
    object: 'block',
    type: 'heading_3',
    heading_3: {
      rich_text: [richText(text)],
    },
  };
}

export function paragraph(text: string, annotations?: { bold?: boolean; italic?: boolean }) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: {
      rich_text: text ? [richText(text, annotations)] : [],
    },
  };
}

export function bulletItem(text: string, boldPrefix?: string, linkUrl?: string | null) {
  const elements = [];
  if (boldPrefix) {
    elements.push(richText(boldPrefix, { bold: true }));
  }
  elements.push(richText(text, { url: linkUrl }));
  return {
    object: 'block',
    type: 'bulleted_list_item',
    bulleted_list_item: {
      rich_text: elements,
    },
  };
}

export function callout(text: string, emoji = '💡', color = 'default') {
  const chunks = splitTextChunks(text, 1850);
  return {
    object: 'block',
    type: 'callout',
    callout: {
      icon: { type: 'emoji', emoji },
      color,
      rich_text: (chunks.length ? chunks : ['']).slice(0, 5).map((c) => richText(c)),
    },
  };
}

export function quote(text: string) {
  return {
    object: 'block',
    type: 'quote',
    quote: {
      rich_text: [richText(text)],
    },
  };
}

export function multiChunkQuotes(text: string): any[] {
  const chunks = splitTextChunks(text, 1850);
  if (!chunks.length) return [];
  return chunks.map((chunk) => quote(chunk));
}

export function divider() {
  return {
    object: 'block',
    type: 'divider',
    divider: {},
  };
}

export function toggle(title: string, children: any[]) {
  return {
    object: 'block',
    type: 'toggle',
    toggle: {
      rich_text: [richText(title, { bold: true })],
      children: children.slice(0, 80),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Campaign Brief Blocks Builder                                      */
/* ------------------------------------------------------------------ */

export interface CampaignBriefSyncStats {
  totalProspects: number;
  shortlistedCount: number;
  draftsReadyCount: number;
  syncedAtIso?: string;
}

export function buildCampaignSummaryCallout(
  brief: StructuredBrief,
  stats?: CampaignBriefSyncStats,
) {
  const p = brief.project;
  const lines = [
    `Primary Objective: ${p.primary_objective || p.description || 'Campaign outreach and partner discovery'}`,
  ];

  if (stats) {
    const syncDate = stats.syncedAtIso
      ? new Date(stats.syncedAtIso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      : null;
    lines.push(
      `Pipeline Snapshot: ${stats.totalProspects} researched prospects · ${stats.shortlistedCount} shortlisted · ${stats.draftsReadyCount} personalized outreach drafts ready${syncDate ? ` · Synced ${syncDate}` : ''}`,
    );
  }

  return callout(lines.join('\n'), '🎯', 'blue_background');
}

export function buildCampaignBriefBlocks(
  brief: StructuredBrief,
  stats?: CampaignBriefSyncStats,
): any[] {
  const blocks: any[] = [];
  const p = brief.project;

  blocks.push(buildCampaignSummaryCallout(brief, stats));

  if (p.description && p.description !== p.primary_objective) {
    blocks.push(paragraph(p.description));
  }

  if (p.secondary_objectives?.length) {
    const objChildren = p.secondary_objectives.map((o) => bulletItem(o));
    blocks.push(toggle('Secondary Objectives', objChildren));
  }

  if (p.success_metrics?.length) {
    const metricChildren = p.success_metrics.map((m) => bulletItem(m));
    blocks.push(toggle('Success Metrics', metricChildren));
  }

  const guardrailItems: any[] = [];
  if (brief.outreach?.channels?.length) {
    guardrailItems.push(bulletItem(brief.outreach.channels.join(', '), 'Outreach Channels: '));
  }
  if (brief.personalization?.tone?.length) {
    guardrailItems.push(bulletItem(brief.personalization.tone.join(', '), 'Tone & Voice: '));
  }
  for (const constraint of brief.constraints || []) {
    guardrailItems.push(bulletItem(constraint, 'Constraint: '));
  }
  if (guardrailItems.length > 0) {
    blocks.push(toggle('Outreach Channels, Tone & Guardrails', guardrailItems));
  }

  if (brief.targets?.length) {
    blocks.push(heading2('Target Audiences & Qualification'));

    for (const t of brief.targets) {
      const targetBlocks: any[] = [];
      if (t.description) {
        targetBlocks.push(paragraph(`Target Description: ${t.description}`));
      }
      if (t.geography?.length) {
        targetBlocks.push(bulletItem(t.geography.join(', '), 'Geographies: '));
      }
      if (t.qualification_criteria?.length) {
        targetBlocks.push(paragraph('Qualification Criteria:', { bold: true }));
        for (const qc of t.qualification_criteria) {
          targetBlocks.push(bulletItem(qc.text));
        }
      }
      if (t.exclusion_criteria?.length) {
        targetBlocks.push(paragraph('Exclusions (Hard Disqualifiers):', { bold: true }));
        for (const exc of t.exclusion_criteria) {
          targetBlocks.push(bulletItem(`⚠️ ${exc.text}`));
        }
      }

      blocks.push(
        toggle(
          `Target Group: ${t.target_type} (${t.entity_kind}) — Priority: ${(t.priority || 'primary').toUpperCase()}`,
          targetBlocks.length ? targetBlocks : [paragraph('Standard campaign qualification rules apply.')],
        ),
      );
    }
  }

  blocks.push(divider());
  blocks.push(heading2('👥 Prospects & Personalized Outreach'));
  blocks.push(
    paragraph(
      'Scroll right in the table to read Top Subject Line, Primary Email Draft, and LinkedIn / DM Draft inline — or hover any Prospect name and click OPEN to inspect the full multi-channel outreach suite and verified source dossier.',
      { italic: true },
    ),
  );
  return blocks;
}

/* ------------------------------------------------------------------ */
/* Prospects Database Schema Definition                               */
/* ------------------------------------------------------------------ */

export function buildProspectsDatabaseProperties(options?: {
  sourcesDatabaseId?: string;
  outreachDatabaseId?: string;
}): Record<string, any> {
  const props: Record<string, any> = {
    Prospect: { title: {} },
    'Lead Status': {
      select: {
        options: [
          { name: 'To Review', color: 'yellow' },
          { name: 'Personalized', color: 'blue' },
          { name: 'Sent', color: 'purple' },
          { name: 'Engaged', color: 'green' },
          { name: 'Qualified', color: 'green' },
          { name: 'More Research', color: 'orange' },
          { name: 'Rejected', color: 'red' },
        ],
      },
    },
    'Qualification Rating': {
      select: {
        options: [
          { name: 'Highly Relevant', color: 'green' },
          { name: 'Strong Fit', color: 'blue' },
          { name: 'Possible Fit', color: 'yellow' },
          { name: 'Weak Fit', color: 'orange' },
          { name: 'Not Relevant', color: 'gray' },
          { name: 'Unassessed', color: 'default' },
        ],
      },
    },
    'Fit Score': {
      number: { format: 'number' },
    },
    Verification: {
      select: {
        options: [
          { name: 'Verified', color: 'green' },
          { name: 'Sources found', color: 'blue' },
          { name: 'Partially verified', color: 'yellow' },
          { name: 'Limited evidence', color: 'orange' },
          { name: 'Needs verification', color: 'gray' },
        ],
      },
    },
    'Review Status': {
      select: {
        options: [
          { name: 'Needs Review', color: 'yellow' },
          { name: 'To Review', color: 'yellow' },
          { name: 'Personalized', color: 'blue' },
          { name: 'Shortlisted', color: 'green' },
          { name: 'Sent / Contacted', color: 'purple' },
          { name: 'Sent', color: 'purple' },
          { name: 'Engaged', color: 'green' },
          { name: 'Qualified', color: 'green' },
          { name: 'More Research Needed', color: 'orange' },
          { name: 'More Research', color: 'orange' },
          { name: 'Rejected', color: 'red' },
          { name: 'Removed in Marcom', color: 'gray' },
        ],
      },
    },
    'Outreach Status': {
      select: {
        options: [
          { name: 'Approved', color: 'green' },
          { name: 'Draft Ready', color: 'purple' },
          { name: 'Needs Revision', color: 'orange' },
          { name: 'Rejected', color: 'red' },
          { name: 'Sent', color: 'blue' },
          { name: 'Pending Generation', color: 'default' },
        ],
      },
    },
    Entity: {
      select: {
        options: [
          { name: 'Person', color: 'blue' },
          { name: 'Organisation', color: 'orange' },
        ],
      },
    },
    'Target Segment': {
      select: {},
    },
    'Best Channel': {
      select: {
        options: [
          { name: 'Email', color: 'green' },
          { name: 'LinkedIn', color: 'blue' },
          { name: 'Contact Form', color: 'purple' },
          { name: 'Phone', color: 'yellow' },
          { name: 'Website', color: 'gray' },
          { name: 'Research Needed', color: 'default' },
        ],
      },
    },
    'Top Subject Line': { rich_text: {} },
    'Primary Email Draft': { rich_text: {} },
    'LinkedIn / DM Draft': { rich_text: {} },
    'WhatsApp Draft': { rich_text: {} },
    'Website Form Draft': { rich_text: {} },
    'Follow-Up Email Draft': { rich_text: {} },
    'Research Source Links': { rich_text: {} },
    'Role / Title': { rich_text: {} },
    Organisation: { rich_text: {} },
    Location: { rich_text: {} },
    Email: { email: {} },
    Phone: { phone_number: {} },
    LinkedIn: { url: {} },
    Website: { url: {} },
    Sources: { number: { format: 'number' } },
    'Researched Date': { date: {} },
    'Record ID': { rich_text: {} },
  };

  if (options?.sourcesDatabaseId) {
    props['Research Sources'] = {
      relation: {
        database_id: options.sourcesDatabaseId,
        single_property: {},
      },
    };
  }

  if (options?.outreachDatabaseId) {
    props['Outreach Messages'] = {
      relation: {
        database_id: options.outreachDatabaseId,
        single_property: {},
      },
    };
  }

  return props;
}

export function buildProspectsDatabaseSchema(
  parentPageId: string,
  options?: {
    sourcesDatabaseId?: string;
    outreachDatabaseId?: string;
  },
) {
  return {
    parent: {
      type: 'page_id',
      page_id: parentPageId,
    },
    icon: { type: 'emoji', emoji: '👥' },
    title: [richText('Prospects Review Database')],
    properties: buildProspectsDatabaseProperties(options),
  };
}

/* ------------------------------------------------------------------ */
/* Sources Database Schema & Page Builders                            */
/* ------------------------------------------------------------------ */

export function buildSourcesDatabaseSchema(parentPageId: string, leadsDatabaseId?: string) {
  const properties: Record<string, any> = {
    Source: { title: {} },
    URL: { url: {} },
    'Source Type': {
      select: {
        options: [
          { name: 'Company Website', color: 'blue' },
          { name: 'LinkedIn', color: 'blue' },
          { name: 'News / Article', color: 'green' },
          { name: 'Registry / Directory', color: 'yellow' },
          { name: 'Social Profile', color: 'pink' },
          { name: 'Author Website', color: 'purple' },
          { name: 'Press / Publication', color: 'orange' },
          { name: 'Other', color: 'gray' },
        ],
      },
    },
    'Evidence / Description': { rich_text: {} },
    'Source ID': { rich_text: {} },
    'Prospect Record ID': { rich_text: {} },
    'Researched Date': { date: {} },
  };

  if (leadsDatabaseId) {
    properties['Lead'] = {
      relation: {
        database_id: leadsDatabaseId,
        single_property: {},
      },
    };
  }

  return {
    parent: {
      type: 'page_id',
      page_id: parentPageId,
    },
    icon: { type: 'emoji', emoji: '🔗' },
    title: [richText('Research Sources Database')],
    properties,
  };
}

export function buildSourcePageProperties(
  source: {
    id: string;
    url: string;
    title?: string | null;
    source_type?: string | null;
  },
  prospect: {
    recordId: string;
    name: string;
    researchedAt?: string;
  },
  leadPageId?: string,
  evidenceSnippet?: string | null,
): Record<string, any> {
  const validUrl = normalizeHttpUrl(source.url);
  const stableSourceKey = `${prospect.recordId}:${source.id}`;
  const titleText = (source.title || source.url || 'Untitled Source').trim();

  const props: Record<string, any> = {
    Source: {
      title: [richText(titleText)],
    },
    'Source ID': {
      rich_text: [richText(stableSourceKey)],
    },
    'Prospect Record ID': {
      rich_text: [richText(prospect.recordId)],
    },
  };

  if (validUrl) {
    props.URL = { url: validUrl };
  }

  if (source.source_type) {
    props['Source Type'] = {
      select: { name: sanitizeSelectOption(source.source_type, 'Other') },
    };
  }

  if (evidenceSnippet) {
    props['Evidence / Description'] = {
      rich_text: splitTextChunks(evidenceSnippet, 1850).slice(0, 3).map((c) => richText(c)),
    };
  }

  if (prospect.researchedAt) {
    const d = new Date(prospect.researchedAt);
    if (!Number.isNaN(d.getTime())) {
      props['Researched Date'] = { date: { start: d.toISOString().split('T')[0]! } };
    }
  }

  if (leadPageId) {
    props['Lead'] = {
      relation: [{ id: leadPageId }],
    };
  }

  return props;
}

export function buildSourcePageBodyBlocks(
  source: {
    id: string;
    url: string;
    title?: string | null;
    source_type?: string | null;
  },
  prospect: {
    name: string;
  },
  evidenceList?: Array<{ claim: string; quote?: string | null; confidence: string }>,
): any[] {
  const blocks: any[] = [];
  const validUrl = normalizeHttpUrl(source.url);

  blocks.push(
    callout(
      `Source for: ${prospect.name}\nType: ${source.source_type || 'web'}${validUrl ? `\nLink: ${validUrl}` : ''}`,
      '🔗',
      'blue_background',
    ),
  );

  if (evidenceList && evidenceList.length > 0) {
    blocks.push(heading3('Verified Claims & Evidence'));
    for (const ev of evidenceList) {
      const quote = ev.quote ? `\n"${ev.quote}"` : '';
      blocks.push(bulletItem(`[${ev.confidence.toUpperCase()}] ${ev.claim}${quote}`));
    }
  }

  return blocks;
}

/* ------------------------------------------------------------------ */
/* Outreach Messages Database Schema & Page Builders                  */
/* ------------------------------------------------------------------ */

export function buildOutreachMessagesDatabaseSchema(
  parentPageId: string,
  leadsDatabaseId?: string,
) {
  const properties: Record<string, any> = {
    Message: { title: {} },
    Platform: {
      select: {
        options: [
          { name: 'Email', color: 'green' },
          { name: 'LinkedIn', color: 'blue' },
          { name: 'WhatsApp', color: 'green' },
          { name: 'Website Form', color: 'purple' },
          { name: 'Follow-up Email', color: 'yellow' },
          { name: 'Instagram', color: 'pink' },
          { name: 'X / Twitter', color: 'gray' },
          { name: 'Other', color: 'default' },
        ],
      },
    },
    'Subject Line': { rich_text: {} },
    'Full Content': { rich_text: {} },
    'Message Status': {
      select: {
        options: [
          { name: 'Draft Ready', color: 'purple' },
          { name: 'Approved', color: 'green' },
          { name: 'Needs Revision', color: 'orange' },
          { name: 'Sent', color: 'blue' },
          { name: 'Rejected', color: 'red' },
        ],
      },
    },
    'Created Date': { date: {} },
    'Last Updated Date': { date: {} },
    'Sent Date': { date: {} },
    'Message ID': { rich_text: {} },
    'Prospect Record ID': { rich_text: {} },
    Version: { number: { format: 'number' } },
  };

  if (leadsDatabaseId) {
    properties['Lead'] = {
      relation: {
        database_id: leadsDatabaseId,
        single_property: {},
      },
    };
  }

  return {
    parent: {
      type: 'page_id',
      page_id: parentPageId,
    },
    icon: { type: 'emoji', emoji: '✉️' },
    title: [richText('Outreach Messages Database')],
    properties,
  };
}

export interface OutreachMessageItem {
  messageKey: string;
  recordId: string;
  prospectName: string;
  platform: string;
  subject?: string | null;
  content: string;
  status: 'Draft Ready' | 'Approved' | 'Needs Revision' | 'Sent' | 'Rejected';
  createdAt?: string | null;
  updatedAt?: string | null;
  sentAt?: string | null;
  version?: number;
}

export function buildOutreachMessagePageProperties(
  item: OutreachMessageItem,
  leadPageId?: string,
): Record<string, any> {
  const titleText = `${item.prospectName} – ${item.platform}`;
  const contentChunks = splitTextChunks(item.content, 1850).slice(0, 10);

  const props: Record<string, any> = {
    Message: {
      title: [richText(titleText)],
    },
    Platform: {
      select: { name: sanitizeSelectOption(item.platform, 'Other') },
    },
    'Message Status': {
      select: { name: item.status },
    },
    'Message ID': {
      rich_text: [richText(item.messageKey)],
    },
    'Prospect Record ID': {
      rich_text: [richText(item.recordId)],
    },
    'Full Content': {
      rich_text: contentChunks.map((c) => richText(c)),
    },
  };

  if (item.subject) {
    props['Subject Line'] = {
      rich_text: [richText(item.subject)],
    };
  }

  if (typeof item.version === 'number') {
    props.Version = { number: item.version };
  }

  if (item.createdAt) {
    const d = new Date(item.createdAt);
    if (!Number.isNaN(d.getTime())) {
      props['Created Date'] = { date: { start: d.toISOString() } };
    }
  }

  if (item.updatedAt) {
    const d = new Date(item.updatedAt);
    if (!Number.isNaN(d.getTime())) {
      props['Last Updated Date'] = { date: { start: d.toISOString() } };
    }
  }

  if (item.sentAt) {
    const d = new Date(item.sentAt);
    if (!Number.isNaN(d.getTime())) {
      props['Sent Date'] = { date: { start: d.toISOString() } };
    }
  }

  if (leadPageId) {
    props['Lead'] = {
      relation: [{ id: leadPageId }],
    };
  }

  return props;
}

export function buildOutreachMessagePageBodyBlocks(
  item: OutreachMessageItem,
): any[] {
  const blocks: any[] = [];

  const calloutLines = [
    `Lead: ${item.prospectName}`,
    `Platform: ${item.platform}`,
    `Status: ${item.status}`,
    typeof item.version === 'number' ? `Version: ${item.version}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  blocks.push(callout(calloutLines, '✉️', 'blue_background'));

  if (item.subject) {
    blocks.push(heading3('Subject Line'));
    blocks.push(paragraph(item.subject, { bold: true }));
  }

  blocks.push(heading3('Full Message Content'));
  blocks.push(...multiChunkQuotes(item.content));

  return blocks;
}

/* ------------------------------------------------------------------ */
/* Prospect Database Row Properties Builder                           */
/* ------------------------------------------------------------------ */

function resolveBestChannelLabel(
  entry: ResearchEntry,
  draft?: PersonalizationEntry,
): string {
  const contacts = contactsOf(entry);
  const recChannel = (draft?.strategy as Record<string, any> | null | undefined)?.recommended_channel;
  if (recChannel === 'email') return 'Email';
  if (recChannel === 'linkedin') return 'LinkedIn';
  if (recChannel === 'contact_form') return 'Contact Form';
  if (recChannel === 'phone') return 'Phone';

  if (normalizeEmail(contacts.email)) return 'Email';
  if (normalizeHttpUrl(contacts.linkedin)) return 'LinkedIn';
  if (normalizeHttpUrl(contacts.contactForm)) return 'Contact Form';
  if (normalizePhone(contacts.phone)) return 'Phone';
  if (normalizeHttpUrl(contacts.website)) return 'Website';
  return 'Research Needed';
}

export function buildProspectPageProperties(
  entry: ResearchEntry,
  draft?: PersonalizationEntry,
  options?: {
    sourcePageIds?: string[];
    messagePageIds?: string[];
  },
): Record<string, any> {
  const r = entry.record;
  const name = (r.identity?.name || entry.seed?.name || 'Unnamed Prospect').trim();
  const contacts = contactsOf(entry);
  const verification = verificationOf(entry);
  const location = [r.location, r.country].filter(Boolean).join(', ');

  const ratingLabel = sanitizeSelectOption(formatFitBand(r.fit?.band), 'Unassessed');
  const verificationLabel = sanitizeSelectOption(verification.label, 'Sources found');

  const leadStatusKey = resolveLeadStatus(entry);
  const leadStatusConfig = LEAD_STATUS_CONFIG[leadStatusKey] || LEAD_STATUS_CONFIG.to_review;

  let reviewStatus = 'Needs Review';
  if (leadStatusKey === 'qualified') {
    reviewStatus = 'Qualified';
  } else if (leadStatusKey === 'engaged') {
    reviewStatus = 'Engaged';
  } else if (leadStatusKey === 'sent' || entry.relationship_status === 'contacted') {
    reviewStatus = 'Sent / Contacted';
  } else if (leadStatusKey === 'rejected' || entry.review?.status === 'rejected') {
    reviewStatus = 'Rejected';
  } else if (leadStatusKey === 'more_research' || entry.review?.status === 'enrichment_requested') {
    reviewStatus = 'More Research Needed';
  } else if (leadStatusKey === 'personalized' || entry.review?.status === 'shortlisted' || Boolean(draft?.copy)) {
    reviewStatus = 'Personalized';
  }

  let outreachStatus = 'Pending Generation';
  if (leadStatusKey === 'sent' || leadStatusKey === 'engaged' || leadStatusKey === 'qualified' || entry.relationship_status === 'contacted') {
    outreachStatus = 'Sent';
  } else if (draft?.copy) {
    if (draft.status === 'approved') {
      outreachStatus = 'Approved';
    } else if (draft.status === 'needs_more_research') {
      outreachStatus = 'Needs Revision';
    } else if (draft.status === 'rejected') {
      outreachStatus = 'Rejected';
    } else {
      outreachStatus = 'Draft Ready';
    }
  }

  const topSubject = draft?.copy?.subject_lines?.[0]?.text || '';
  const primaryEmailChunks = draft?.copy?.email_body
    ? splitTextChunks(draft.copy.email_body, 1850).slice(0, 5)
    : [];
  const linkedinChunks = draft?.copy?.linkedin_message
    ? splitTextChunks(draft.copy.linkedin_message, 1850).slice(0, 2)
    : [];
  const whatsappChunks = draft?.copy?.linkedin_message
    ? splitTextChunks(draft.copy.linkedin_message, 1850).slice(0, 2)
    : [];
  const websiteFormChunks = draft?.copy?.email_body
    ? splitTextChunks(draft.copy.email_body, 1850).slice(0, 5)
    : [];
  const followUpChunks = draft?.copy?.follow_up_body
    ? splitTextChunks(draft.copy.follow_up_body, 1850).slice(0, 3)
    : [];

  // Build clickable rich_text items for every research source right inside the single database row
  const sourceLinkRichText: any[] = [];
  if (Array.isArray(r.sources) && r.sources.length > 0) {
    r.sources.slice(0, 12).forEach((src, idx) => {
      const validSrcUrl = normalizeHttpUrl(src.url);
      const label = (src.title || src.url || `Source ${idx + 1}`).trim().slice(0, 140);
      if (idx > 0) {
        sourceLinkRichText.push(richText('\n'));
      }
      sourceLinkRichText.push(
        richText(`• ${label}`, validSrcUrl ? { url: validSrcUrl } : undefined),
      );
    });
  }

  // Also check named key_contacts if primary contact is absent on an organisation record
  const fallbackKeyEmail = r.key_contacts?.find((k) => normalizeEmail(k.email))?.email ?? null;
  const fallbackKeyLinkedIn =
    r.key_contacts?.find((k) => normalizeHttpUrl(k.linkedin_url))?.linkedin_url ?? null;

  const validEmail = normalizeEmail(contacts.email) || normalizeEmail(fallbackKeyEmail);
  const validPhone = normalizePhone(contacts.phone);
  const validLinkedin =
    normalizeHttpUrl(contacts.linkedin) || normalizeHttpUrl(fallbackKeyLinkedIn);
  const validWebsite =
    normalizeHttpUrl(contacts.website) || normalizeHttpUrl(contacts.contactForm);

  const entityName = r.identity?.entity_kind === 'organisation' ? 'Organisation' : 'Person';
  const bestChannel = resolveBestChannelLabel(entry, draft);

  const props: Record<string, any> = {
    Prospect: {
      title: [richText(name)],
    },
    'Lead Status': {
      select: { name: leadStatusConfig.notionName },
    },
    'Qualification Rating': {
      select: { name: ratingLabel },
    },
    Verification: {
      select: { name: verificationLabel },
    },
    'Review Status': {
      select: { name: reviewStatus },
    },
    'Outreach Status': {
      select: { name: outreachStatus },
    },
    Entity: {
      select: { name: entityName },
    },
    'Best Channel': {
      select: { name: bestChannel },
    },
    Sources: {
      number: Array.isArray(r.sources) ? r.sources.length : 0,
    },
    'Record ID': {
      rich_text: [richText(r.record_id)],
    },
  };

  if (options?.sourcePageIds && options.sourcePageIds.length > 0) {
    props['Research Sources'] = {
      relation: options.sourcePageIds.map((id) => ({ id })),
    };
  }

  if (options?.messagePageIds && options.messagePageIds.length > 0) {
    props['Outreach Messages'] = {
      relation: options.messagePageIds.map((id) => ({ id })),
    };
  }

  if (typeof r.fit?.score === 'number' && Number.isFinite(r.fit.score)) {
    props['Fit Score'] = { number: Math.round(r.fit.score) };
  }

  if (r.target_type?.trim()) {
    props['Target Segment'] = { select: { name: sanitizeSelectOption(r.target_type) } };
  }

  props['Role / Title'] = { rich_text: r.role ? [richText(r.role)] : [] };
  props['Organisation'] = { rich_text: r.organisation ? [richText(r.organisation)] : [] };
  props['Location'] = { rich_text: location ? [richText(location)] : [] };
  props['Top Subject Line'] = { rich_text: topSubject ? [richText(topSubject)] : [] };
  props['Primary Email Draft'] = {
    rich_text: primaryEmailChunks.map((chunk) => richText(chunk)),
  };
  props['LinkedIn / DM Draft'] = {
    rich_text: linkedinChunks.map((chunk) => richText(chunk)),
  };
  props['WhatsApp Draft'] = {
    rich_text: whatsappChunks.map((chunk) => richText(chunk)),
  };
  props['Website Form Draft'] = {
    rich_text: websiteFormChunks.map((chunk) => richText(chunk)),
  };
  props['Follow-Up Email Draft'] = {
    rich_text: followUpChunks.map((chunk) => richText(chunk)),
  };
  props['Research Source Links'] = {
    rich_text: sourceLinkRichText,
  };

  // Notion API 2022-06-28 strictly requires typed property objects ({ email }, { url }, { phone_number })
  if (validEmail) {
    props.Email = { email: validEmail };
  }
  if (validPhone) {
    props.Phone = { phone_number: validPhone };
  }
  if (validLinkedin) {
    props.LinkedIn = { url: validLinkedin };
  }
  if (validWebsite) {
    props.Website = { url: validWebsite };
  }

  if (r.researched_at) {
    const parsedDate = new Date(r.researched_at);
    if (!Number.isNaN(parsedDate.getTime())) {
      const isoDate = parsedDate.toISOString().split('T')[0]!;
      props['Researched Date'] = { date: { start: isoDate } };
    }
  }

  return props;
}

/* ------------------------------------------------------------------ */
/* Prospect Page Dossier Body Blocks Builder                          */
/* ------------------------------------------------------------------ */

export interface ProspectBodyBlockOptions {
  /** Optional revision or sync notice shown inside the Outreach Strategy callout */
  syncNote?: string | null;
  /** Optional top-of-page banner warning (e.g. when a prospect was removed in Marcom) */
  statusBanner?: string | null;
  /** Optional backup of a previous draft before Marcom regeneration */
  previousDraftBackup?: {
    subjectLine?: string | null;
    emailBody: string;
    linkedinMessage?: string | null;
    savedAtIso?: string;
  } | null;
}

export function buildProspectSummaryCallout(
  entry: ResearchEntry,
  statusBanner?: string | null,
) {
  const r = entry.record;
  const verification = verificationOf(entry);
  const fitScorePart =
    typeof r.fit?.score === 'number'
      ? `Fit Rating: ${formatFitBand(r.fit?.band)} (${Math.round(r.fit.score)}/100)`
      : `Fit Rating: ${formatFitBand(r.fit?.band)}`;

  const summaryCalloutText = [
    statusBanner || null,
    `Verification Status: ${verification.label} (${r.research_confidence ?? 'medium'} confidence) · ${fitScorePart}`,
    r.fit?.rationale ? `Fit Rationale: ${r.fit.rationale}` : null,
    r.reason_for_relevance ? `Why Relevant: ${r.reason_for_relevance}` : null,
    entry.review?.note ? `Reviewer Note: ${entry.review.note}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return callout(
    summaryCalloutText,
    statusBanner ? '⚠️' : '🛡️',
    statusBanner ? 'yellow_background' : 'gray_background',
  );
}

export function buildProspectPageBodyBlocks(
  entry: ResearchEntry,
  draft?: PersonalizationEntry,
  options?: ProspectBodyBlockOptions,
): any[] {
  const r = entry.record;
  const contacts = contactsOf(entry);
  const blocks: any[] = [];

  // 1. Executive Summary Callout
  blocks.push(buildProspectSummaryCallout(entry, options?.statusBanner));

  // 2. Personalized Outreach Strategy & Message Drafts — placed FIRST at top of page body for immediate review
  blocks.push(heading2('✉️ Personalized Outreach Strategy & Drafts'));

  if (draft?.copy) {
    const strat = (draft.strategy || {}) as Record<string, any>;
    const hooks = Array.isArray(strat.hooks) ? strat.hooks : [];
    const primaryHook =
      hooks.find((h: any) => h?.id === strat.primary_hook_id) ||
      hooks[0] ||
      strat.hook ||
      null;

    let revisionLine: string | null = options?.syncNote || null;
    if (!revisionLine && draft.updated_at && draft.generated_at) {
      const genMs = Date.parse(draft.generated_at);
      const updMs = Date.parse(draft.updated_at);
      if (
        (Number.isFinite(genMs) && Number.isFinite(updMs) && updMs - genMs > 5000) ||
        draft.edited_by_human ||
        (draft.auto_revisions ?? 0) > 0
      ) {
        const formattedTime = new Date(draft.updated_at)
          .toISOString()
          .replace('T', ' ')
          .slice(0, 16);
        const editSource = draft.edited_by_human ? 'Human-edited' : 'Regenerated in Marcom';
        revisionLine = `🔄 ${editSource} (${formattedTime} UTC) — earlier inline comments on the draft below may refer to a previous version.`;
      }
    }

    const strategyParts = [
      revisionLine,
      strat.recommended_channel
        ? `📬 Recommended Channel: ${String(strat.recommended_channel).toUpperCase()}${strat.channel_reason ? ` — ${strat.channel_reason}` : ''}`
        : null,
      strat.angle ? `🎯 Outreach Angle: ${strat.angle}` : null,
      primaryHook?.fact ? `💡 Verified Hook: ${primaryHook.fact}` : null,
      strat.recipient_incentive ? `🎁 Recipient Incentive: ${strat.recipient_incentive}` : null,
      Array.isArray(strat.avoid) && strat.avoid.length
        ? `⚠️ Guardrails / Avoid: ${strat.avoid.join('; ')}`
        : null,
      Array.isArray(strat.human_checks) && strat.human_checks.length
        ? `🔍 Checks Before Sending: ${strat.human_checks.join('; ')}`
        : null,
    ]
      .filter(Boolean)
      .join('\n');

    if (strategyParts) {
      blocks.push(callout(strategyParts, '🎯', 'blue_background'));
    }

    if (draft.copy.subject_lines?.length) {
      blocks.push(heading3('Subject Line Options'));
      for (const subj of draft.copy.subject_lines) {
        blocks.push(bulletItem(subj.text, `[${subj.style.toUpperCase()}] `));
      }
    }

    if (draft.copy.email_body) {
      blocks.push(heading3('Primary Email Draft'));
      blocks.push(...multiChunkQuotes(draft.copy.email_body));
    }

    if (draft.copy.linkedin_message) {
      blocks.push(heading3('LinkedIn / Direct Message'));
      blocks.push(...multiChunkQuotes(draft.copy.linkedin_message));
    }

    if (draft.copy.linkedin_message) {
      blocks.push(heading3('WhatsApp Message'));
      blocks.push(...multiChunkQuotes(draft.copy.linkedin_message));
    }

    if (draft.copy.email_body) {
      blocks.push(heading3('Website Contact Form Message'));
      blocks.push(...multiChunkQuotes(draft.copy.email_body));
    }

    if (draft.copy.follow_up_body) {
      blocks.push(heading3('Follow-Up Email (4–6 Days Later)'));
      blocks.push(...multiChunkQuotes(draft.copy.follow_up_body));
    }

    if (contacts.extraSocials?.length && draft.copy.linkedin_message) {
      for (const sc of contacts.extraSocials) {
        blocks.push(heading3(`${sc.label} Direct Message`));
        blocks.push(...multiChunkQuotes(draft.copy.linkedin_message));
      }
    }

    if (draft.copy.alternative_opening) {
      blocks.push(
        toggle(
          'Alternative Opening Option',
          multiChunkQuotes(draft.copy.alternative_opening),
        ),
      );
    }

    if (
      options?.previousDraftBackup?.emailBody &&
      options.previousDraftBackup.emailBody.trim() !== (draft.copy.email_body || '').trim()
    ) {
      const backupChildren: any[] = [];
      if (options.previousDraftBackup.subjectLine) {
        backupChildren.push(
          paragraph(`Previous Subject: ${options.previousDraftBackup.subjectLine}`, {
            bold: true,
          }),
        );
      }
      backupChildren.push(...multiChunkQuotes(options.previousDraftBackup.emailBody));
      if (options.previousDraftBackup.linkedinMessage) {
        backupChildren.push(
          paragraph(`Previous LinkedIn / DM: ${options.previousDraftBackup.linkedinMessage}`),
        );
      }
      blocks.push(
        toggle(
          '🕘 Previous Draft Version (Preserved before regeneration)',
          backupChildren,
        ),
      );
    }
  } else {
    blocks.push(
      callout(
        'Personalized outreach drafts have not been generated for this prospect yet. Click "Personalize" on this lead in the Marcom workspace — it will automatically sync all 5 message channels here.',
        '⏳',
        'default',
      ),
    );
  }

  blocks.push(divider());

  if (r.summary) {
    blocks.push(heading3('Executive Overview'));
    for (const chunk of splitTextChunks(r.summary, 1850)) {
      blocks.push(paragraph(chunk));
    }
  }

  // 3. Verified Contact Routes & Key Decision-Makers
  blocks.push(heading3('Verified Contact Routes'));
  let hasAnyRoute = false;

  if (contacts.email) {
    blocks.push(bulletItem(contacts.email, 'Email: '));
    hasAnyRoute = true;
  }
  if (contacts.phone) {
    blocks.push(bulletItem(contacts.phone, 'Phone: '));
    hasAnyRoute = true;
  }
  if (contacts.linkedin) {
    blocks.push(bulletItem(contacts.linkedin, 'LinkedIn: ', contacts.linkedin));
    hasAnyRoute = true;
  }
  if (contacts.website) {
    blocks.push(bulletItem(contacts.website, 'Website: ', contacts.website));
    hasAnyRoute = true;
  }
  if (contacts.contactForm) {
    blocks.push(bulletItem(contacts.contactForm, 'Contact Form: ', contacts.contactForm));
    hasAnyRoute = true;
  }
  if (contacts.extraSocials?.length) {
    for (const sc of contacts.extraSocials) {
      blocks.push(bulletItem(sc.url, `${sc.label}: `, sc.url));
      hasAnyRoute = true;
    }
  }

  if (r.key_contacts?.length) {
    blocks.push(paragraph('Named Decision-Makers / Key Contacts:', { bold: true }));
    for (const kc of r.key_contacts) {
      const details = [
        kc.role || null,
        kc.email || null,
        kc.linkedin_url || null,
      ]
        .filter(Boolean)
        .join(' · ');
      blocks.push(
        bulletItem(
          details ? `${kc.name} — ${details}` : kc.name,
          '👤 ',
          kc.linkedin_url || null,
        ),
      );
      hasAnyRoute = true;
    }
  }

  if (!hasAnyRoute) {
    blocks.push(paragraph('No verified direct contact routes found in public sources yet.'));
  }

  blocks.push(divider());

  // 4. Background & Track Record
  if (
    r.background?.length ||
    r.work_and_projects?.length ||
    r.achievements?.length ||
    r.industry_activity?.length
  ) {
    blocks.push(heading3('Professional Background & Track Record'));
    for (const bg of r.background || []) blocks.push(bulletItem(bg));
    for (const wp of r.work_and_projects || []) blocks.push(bulletItem(wp, 'Key Work: '));
    for (const ac of r.achievements || []) blocks.push(bulletItem(ac, 'Achievement: '));
    for (const ia of r.industry_activity || []) blocks.push(bulletItem(ia, 'Industry Activity: '));
  }

  // 5. Qualification Criteria Assessment
  if (r.qualification_assessment?.length) {
    const criteriaItems = r.qualification_assessment.map((q) => {
      const mark = q.status === 'met' ? '✅' : q.status === 'not_met' ? '❌' : '⚠️';
      return bulletItem(
        `${mark} [${q.status.toUpperCase()}] ${q.criterion}${q.note ? ` — ${q.note}` : ''}`,
      );
    });
    blocks.push(toggle(`Qualification Criteria Assessment (${criteriaItems.length})`, criteriaItems));
  }

  // 6. Contradictions & Open Unknowns (if any)
  if (r.contradictions?.length || r.unknowns?.length) {
    const flagItems: any[] = [];
    for (const c of r.contradictions || []) {
      flagItems.push(bulletItem(c, '⚠️ Contradiction: '));
    }
    for (const u of r.unknowns || []) {
      const text =
        typeof u === 'string'
          ? u
          : `${u.field}: ${u.reason}`;
      flagItems.push(bulletItem(text, '❓ Unconfirmed: '));
    }
    blocks.push(toggle(`Flagged Unknowns & Contradictions (${flagItems.length})`, flagItems));
  }

  // 7. Source Evidence Trail
  if (r.evidence?.length) {
    const evItems = r.evidence.map((ev) => {
      const srcTag = ev.source_ids?.length ? ` (${ev.source_ids.join(', ')})` : '';
      const quoteText = ev.quote ? `\n"${ev.quote}"` : '';
      return bulletItem(`[${ev.confidence.toUpperCase()}]${srcTag} ${ev.claim}${quoteText}`);
    });
    blocks.push(toggle(`Verified Claims & Evidence Quotes (${r.evidence.length})`, evItems));
  }

  // 8. Clickable Source Citations
  if (r.sources?.length) {
    const sourceItems = r.sources.map((src) => {
      const label = `${src.title || src.url} (${src.source_type || 'web'})`;
      return bulletItem(label, `[${src.id}] `, src.url);
    });
    blocks.push(toggle(`Primary Source Links (${r.sources.length})`, sourceItems));
  }

  return blocks;
}
