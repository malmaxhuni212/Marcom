import { z } from 'zod';
import type { ResearchEntry, ReviewStatus } from '@/marcom/schemas/research-record';

export const LeadStatusSchema = z.enum([
  'to_review',
  'personalized',
  'sent',
  'engaged',
  'qualified',
  'more_research',
  'rejected',
]);
export type LeadStatus = z.infer<typeof LeadStatusSchema>;

export const ALL_LEAD_STATUSES: readonly LeadStatus[] = [
  'to_review',
  'personalized',
  'sent',
  'engaged',
  'qualified',
  'more_research',
  'rejected',
] as const;

export interface LeadStatusConfig {
  id: LeadStatus;
  label: string;
  shortLabel: string;
  description: string;
  bg: string;
  fg: string;
  border: string;
  dot: string;
  notionName: string;
  notionColor: string;
  reviewStatus: ReviewStatus;
  relationshipStatus: 'contacted' | 'engaged' | 'qualified' | null;
}

export const LEAD_STATUS_CONFIG: Record<LeadStatus, LeadStatusConfig> = {
  to_review: {
    id: 'to_review',
    label: 'To Review',
    shortLabel: 'To review',
    description: 'Research is complete and the lead is waiting for human review.',
    bg: '#3A2F17',
    fg: '#F2C36B',
    border: '#57461F',
    dot: '#F2C36B',
    notionName: 'To Review',
    notionColor: 'yellow',
    reviewStatus: 'needs_review',
    relationshipStatus: null,
  },
  personalized: {
    id: 'personalized',
    label: 'Personalized',
    shortLabel: 'Personalized',
    description: 'Personalised outreach has been prepared for the lead.',
    bg: '#10261B',
    fg: '#8EE6B6',
    border: '#1B472E',
    dot: '#8EE6B6',
    notionName: 'Personalized',
    notionColor: 'blue',
    reviewStatus: 'shortlisted',
    relationshipStatus: null,
  },
  sent: {
    id: 'sent',
    label: 'Sent',
    shortLabel: 'Sent',
    description: 'An outreach message has actually been sent.',
    bg: '#12313A',
    fg: '#9BE6EE',
    border: '#235360',
    dot: '#9BE6EE',
    notionName: 'Sent',
    notionColor: 'purple',
    reviewStatus: 'shortlisted',
    relationshipStatus: 'contacted',
  },
  engaged: {
    id: 'engaged',
    label: 'Engaged',
    shortLabel: 'Engaged',
    description: 'The lead has responded to our outreach.',
    bg: '#13383F',
    fg: '#5ED3DF',
    border: '#235D67',
    dot: '#5ED3DF',
    notionName: 'Engaged',
    notionColor: 'green',
    reviewStatus: 'shortlisted',
    relationshipStatus: 'engaged',
  },
  qualified: {
    id: 'qualified',
    label: 'Qualified',
    shortLabel: 'Qualified',
    description:
      'The lead has shown meaningful interest and progressed to a concrete next step (meeting, collaboration, details request).',
    bg: '#0F3523',
    fg: '#5BD69A',
    border: '#1A5A3B',
    dot: '#5BD69A',
    notionName: 'Qualified',
    notionColor: 'green',
    reviewStatus: 'shortlisted',
    relationshipStatus: 'qualified',
  },
  more_research: {
    id: 'more_research',
    label: 'More Research',
    shortLabel: 'More research',
    description: 'The lead needs additional research before we can decide how to proceed.',
    bg: '#382313',
    fg: '#F2A46B',
    border: '#5C381E',
    dot: '#F2A46B',
    notionName: 'More Research',
    notionColor: 'orange',
    reviewStatus: 'enrichment_requested',
    relationshipStatus: null,
  },
  rejected: {
    id: 'rejected',
    label: 'Rejected',
    shortLabel: 'Rejected',
    description: 'The lead has been reviewed and is not suitable to pursue.',
    bg: '#2A1715',
    fg: '#F7B1AA',
    border: '#4D2420',
    dot: '#F7B1AA',
    notionName: 'Rejected',
    notionColor: 'red',
    reviewStatus: 'rejected',
    relationshipStatus: null,
  },
};

/**
 * Resolves the authoritative lead-level status for a research entry,
 * preserving backwards compatibility with legacy `relationship_status` and `review.status`.
 */
export function resolveLeadStatus(
  entry: ResearchEntry,
  sentOverrides?: Record<string, boolean>,
): LeadStatus {
  const recId = entry.record.record_id;
  const isOverriddenSent = Boolean(sentOverrides?.[recId]);
  const rel = (entry.relationship_status || '').trim().toLowerCase();

  // If relationship_status indicates a higher/sent stage while lead_status is unset or still in pre-send stages
  if (rel === 'qualified' && (!entry.lead_status || entry.lead_status === 'to_review' || entry.lead_status === 'personalized' || entry.lead_status === 'sent' || entry.lead_status === 'engaged')) {
    return 'qualified';
  }
  if ((rel === 'engaged' || rel === 'responded') && (!entry.lead_status || entry.lead_status === 'to_review' || entry.lead_status === 'personalized' || entry.lead_status === 'sent')) {
    return 'engaged';
  }
  if ((rel === 'contacted' || rel === 'sent' || isOverriddenSent) && (!entry.lead_status || entry.lead_status === 'personalized' || entry.lead_status === 'to_review')) {
    return 'sent';
  }

  const rev = (entry.review?.status || '').trim().toLowerCase();

  if (entry.lead_status && LeadStatusSchema.safeParse(entry.lead_status).success) {
    // Heal previously personalized leads whose lead_status remained at pre-personalization defaults
    if (
      (entry.lead_status === 'to_review' || entry.lead_status === 'more_research') &&
      rev === 'shortlisted'
    ) {
      return 'personalized';
    }
    return entry.lead_status as LeadStatus;
  }

  // Fallbacks for older entries
  if (rel === 'qualified') return 'qualified';
  if (rel === 'engaged' || rel === 'responded') return 'engaged';
  if (rel === 'contacted' || rel === 'sent' || isOverriddenSent) return 'sent';

  if (rev === 'rejected') return 'rejected';
  if (rev === 'enrichment_requested') return 'more_research';
  if (rev === 'shortlisted') return 'personalized';

  return 'to_review';
}

/**
 * Maps a LeadStatus to the underlying ReviewStatus and relationship_status string
 * to maintain 100% backward compatibility across all legacy routes and repositories.
 */
export function leadStatusToReviewAndRelationship(leadStatus: LeadStatus): {
  reviewStatus: ReviewStatus;
  relationshipStatus: 'contacted' | 'engaged' | 'qualified' | null;
} {
  const config = LEAD_STATUS_CONFIG[leadStatus];
  return {
    reviewStatus: config.reviewStatus,
    relationshipStatus: config.relationshipStatus,
  };
}

/**
 * Maps Notion Lead Status select option text back to MARCOM LeadStatus.
 */
export function mapNotionLeadStatusToMarcom(
  notionStatus: string | null | undefined,
): LeadStatus | null {
  if (!notionStatus) return null;
  const norm = notionStatus.trim().toLowerCase();
  if (norm === 'to review' || norm === 'needs review') return 'to_review';
  if (norm === 'personalized' || norm === 'shortlisted') return 'personalized';
  if (norm === 'sent' || norm === 'sent / contacted') return 'sent';
  if (norm === 'engaged' || norm === 'responded') return 'engaged';
  if (norm === 'qualified') return 'qualified';
  if (norm === 'more research' || norm === 'more research needed') return 'more_research';
  if (norm === 'rejected') return 'rejected';
  return null;
}
