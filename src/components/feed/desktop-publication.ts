import type { Paper } from '../../models/paper.ts';
import type { OpenAlexWork } from '../../services/adapters/open-alex-types.ts';
import { UNNAMED_SOURCE } from '../../utils/open-alex-work.ts';
import { definedFields } from '../../utils/feed-interactions.ts';

/**
 * Save takes both the short byline and a full library copy. Profile records
 * can contain an explicit undefined ID inside either list of credits. Omit
 * only missing keys before handing the selection to the existing actions.
 */
export function desktopPublication(paper: Paper): Paper {
  const incomplete = (credit: string | object) =>
    typeof credit === 'object' && credit !== null && Object.values(credit).includes(undefined);
  if (!paper.authors?.some(incomplete) && !paper.institutions?.some(incomplete)) return paper;
  return {
    ...paper,
    authors: (paper.authors ?? []).map(author => {
      if (typeof author === 'string') return author;
      const { name, ...optional } = author;
      return { name, ...definedFields(optional) };
    }),
    ...(paper.institutions && { institutions: paper.institutions.map(item => definedFields({ ...item })) }),
  };
}

const conferenceTypes = new Set(['conference', 'conference-paper', 'proceedings-article']);
const genericConference = 'Conference paper';
const excludedVenue = /\b(?:tmlr|journals?|transactions|arxiv|biorxiv|medrxiv|zenodo|ssrn|rejected|withdrawn|submitted|submission|retracted|declined|pending|under review|not accepted)\b/i;
const positiveDecision = /\b(?:accepted|published|oral|poster|spotlight)\b/i;

function venueName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name !== UNNAMED_SOURCE && !excludedVenue.test(name.replace(/[_-]/g, ' ')) ? name : null;
}

/** A proceedings record identifies a venue. Only an independently verified
 * conference mark can label it as an acceptance. */
export function conferenceVenue(paper: Partial<Paper>) {
  const conferencePaper = conferenceTypes.has(paper.publicationType ?? '');
  if (!conferencePaper && !conferenceTypes.has(paper.sourceType ?? '')) return null;
  if (paper.publicationStatus === 'retracted') return null;

  // OpenAlex infers sourceType from the work type. A repository can host
  // the paper, but only a conference source supplies the conference name.
  const source = (paper.raw as OpenAlexWork | undefined)?.primary_location?.source;
  if (source?.type === 'conference') return venueName(source.display_name) ?? genericConference;

  // A merge can carry OpenReview's rejected venue alongside a publication
  // decision from another provider. Check the note's own evidence as well.
  const name = venueName(paper.conference);
  const review = paper.openReviewId || paper.openReviewVenueId || paper.provider === 'openreview'
    || paper.sources?.primary === 'openreview' || paper.sources?.enrichedBy?.includes('openreview');
  if (review) {
    const published = paper.publicationStatus === 'published' || paper.publicationStatus === 'accepted';
    if (!conferencePaper || !published || paper.peerReviewed !== true) return null;
    const decision = [name, paper.openReviewVenueId].join(' ').replace(/[_-]/g, ' ');
    if (name && positiveDecision.test(decision) && !excludedVenue.test(decision)) return name;
    // The note alone cannot establish even a generic conference badge.
    if (paper.sources?.primary === 'openreview' && !paper.sources.enrichedBy?.length) return null;
  }
  if (source || paper.venueId || (paper.sourceType && !conferenceTypes.has(paper.sourceType))) return genericConference;
  if (!review && name && paper.sourceType === 'conference') return name;
  // Crossref keeps the title of a proceedings volume in the journal field.
  if (paper.sourceType === 'proceedings-article' || paper.publicationType === 'proceedings-article' || paper.provider === 'crossref') {
    return venueName(paper.journal) ?? genericConference;
  }
  return (paper.sourceType === 'conference' && venueName(paper.sourceName)) || genericConference;
}
