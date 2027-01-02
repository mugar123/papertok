import type { Paper } from '../models/paper.ts';
import type { OpenAlexWork } from '../services/adapters/open-alex-types.ts';

import { studyTypeFromIds, trialRegistrationFromAbstract } from '../models/paper-evidence.ts';
import { PaperBuilder } from '../services/paper-builder.ts';
import { usableOpenAlexAbstract } from './open-alex-abstract.ts';
import { usableOpenAlexConcepts } from './open-alex-concepts.ts';
import { linkedDoi, providerResourceUrl, safeDoiUrl } from './external-url.ts';
import { authorIdentity } from './paper-author-identities.ts';
import { normalizePmid } from './public-navigation.ts';
import { isListedWorkingPaperSeries, openAlexIsWorkingPaper, openAlexPeerReviewed, openAlexPublicationStatus } from './publication-status.ts';

// An OpenAlex work as the app's papers: a whole card (`mapOpenAlexWork`) or the
// fields it adds to a card from another source (`mapOpenAlexEnrichmentWork`).
// Free of browser modules, so the Worker's paper store maps works the same way.

// The top-level fields `mapOpenAlexWork` and `getArxivIdFromWork` read, and
// the only ones a search asks for (`select=`). A works page used to arrive
// whole: 455 KB uncompressed, 65–82 KB on the wire, most of it fields nothing
// here reads (`referenced_works`, `keywords`, `counts_by_year`, the second
// half of `authorships`). Measured 2026-09-16 with this list, before
// `is_retracted` joined it: 326 KB and 45–49 KB. The Worker relays `select` untouched (OPENALEX_PARAMS). Nested
// selection is not something OpenAlex offers, so `authorships` and
// `locations` still travel whole. open-alex-adapter.test.ts holds the guard:
// a work stripped to these fields must map to the same paper as the full one.
export const OPENALEX_WORK_SEARCH_FIELDS = Object.freeze([
  'id',
  'doi',
  'ids',
  'title',
  'type',
  'study_designs',
  'publication_date',
  'publication_year',
  'authorships',
  'abstract_inverted_index',
  'primary_location',
  'locations',
  'open_access',
  'cited_by_count',
  'concepts',
  'topics',
  'primary_topic',
  // `openAlexPublicationStatus` reads it: a search and the lanes of followed
  // authors, institutions, topics and concepts, of the working-paper series
  // and of projects list retracted works too.
  'is_retracted',
]);

// OpenAlex work types, in OpenAlex's current vocabulary. The filter used to ask
// for `proceedings-article`, Crossref's name for a conference paper, which
// OpenAlex no longer uses: `type:proceedings-article` matches zero works
// (probed 2026-09-22 through the Worker relay; `conference-paper` matched 16.2
// million). So the filter that meant "articles and conference papers" had been
// silently returning journal articles alone -- "Segment Anything" (ICCV 2023)
// and every other NeurIPS/CVPR/ICCV paper was invisible to the feed and to the
// search. `scripts/diagnostics/search-coverage-check.mjs` re-runs the probe.
export const OPENALEX_PUBLISHED_TYPES = Object.freeze(['article', 'conference-paper', 'review']);

// What a paper SEARCH accepts, the app's and the MCP server's. A reader looking
// up a specific paper expects the arXiv preprint when that is the record
// OpenAlex carries -- FC-CLIP's most cited record is the preprint
// (W4385645314) -- and a survey when the title is a survey. Category discovery
// also includes economics and finance preprints, whose working papers may have
// no arXiv copy. Queries without those categories keep the narrower list;
// datasets, theses, and paratext are still left out here.
export const OPENALEX_SEARCH_TYPES = Object.freeze([...OPENALEX_PUBLISHED_TYPES, 'preprint']);

// The fields an enrichment of another source's card asks for.
export const OPENALEX_ENRICHMENT_SELECT = [
  'id',
  'doi',
  'ids',
  'concepts',
  'topics',
  'primary_topic',
  'cited_by_count',
  'related_works',
  'locations',
  'primary_location',
  'type',
  'study_designs',
  // `openAlexPublicationStatus` reads it. With PubMed's and Europe PMC's
  // `Retracted Publication` type, it is how a paper another source listed is
  // found to be retracted.
  'is_retracted',
  'open_access',
  // The ids that decide which door a card's author link opens: with one, the
  // explorer asks for the profile once; without, it has to find the author
  // again from the name. Measured 2026-09-07, that is 433 ms against 2462 ms.
  // Subfield selection is refused (`authorships.author.id` answers 400), so
  // this costs the whole authorships array: ~5.7 KB a work.
  'authorships',
  // OpenAlex charges per call, not per field, so this rides along on a request
  // the feed already makes. It costs ~2.6 KB per paper and buys a readable card
  // for the sources that arrive without one -- half of NASA's records, a tenth
  // of Europe PMC's -- which also unlocks the AI explanation, gated on having a
  // usable abstract.
  'abstract_inverted_index',
].join(',');

export type OpenAlexEnrichment = Partial<Paper> & { related_works?: string[] };

function openAlexEvidence(work: OpenAlexWork, abstract: string | undefined) {
  const designs = Array.isArray(work.study_designs) ? work.study_designs : [];
  const studyType = studyTypeFromIds(designs.flatMap(design => typeof design?.id === 'string'
    ? [design.id.replace(/^https:\/\/openalex\.org\/study-designs\//, '')]
    : []));
  const trialRegistration = trialRegistrationFromAbstract(abstract);
  return {
    ...(studyType && { studyType }),
    ...(trialRegistration && { trialRegistration }),
  };
}

/**
 * How many of a work's authorships travel into the enrichment. The select has
 * to ask for the whole array (OpenAlex refuses a subfield), but nothing after
 * it needs more than the authors a card can show: the graft (PaperBuilder)
 * matches against names the paper already has. Unbounded, a 2,000-author
 * collaboration paper mapped to ~150K chars of `authors` — over the persistent
 * store's per-entry cap — so it was never cached across sessions.
 */
export const MAX_ENRICHMENT_AUTHORS = 50;

function normalizeDoi(value: unknown) {
  return String(value || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
}

// The relay checks the encoded id against its 240-character limit. Keep the
// punctuation it accepts and encode parentheses for SICI DOIs.
export function doiPathId(doi: string) {
  const id = `doi:${encodeURIComponent(doi)
    .replace(/[!'()*~]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%(?:2C|2F|3A|7C)/g, escape => decodeURIComponent(escape))}`;
  // URL parsing resolves dot segments between literal path separators.
  return id.length <= 240 && !doi.includes('..') && !doi.split('/').includes('.') ? id : '';
}

function extractArxivId(value: unknown) {
  const text = String(value || '');
  const match = text.match(/(?:arxiv\.org\/(?:abs|pdf)\/|10\.48550\/arxiv\.|arxiv:)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?/i);
  return match?.[1] || '';
}

/**
 * The arXiv id an OpenAlex work is hosted under, if any.
 *
 * OpenAlex indexes the preprint and the published version as one work, and the
 * arXiv id is never a field of its own: it has to be read out of whichever of
 * the identifiers happens to carry it. Exported because the feed and the search
 * want it too — a card without this id can never show the paper's figure.
 */
export function getArxivIdFromWork(work: OpenAlexWork | null | undefined) {
  const direct = extractArxivId(work?.ids?.arxiv);
  if (direct) return direct;

  const candidates = [work?.doi, work?.ids?.doi];
  for (const location of work?.locations || []) {
    candidates.push(location?.landing_page_url, location?.pdf_url, location?.id);
  }
  return candidates.map(extractArxivId).find(Boolean) || '';
}

/**
 * The OpenAlex id (`S…`) of the journal that published a work: its primary
 * location's source, when OpenAlex types that source a journal. A repository
 * (arXiv, SSRN, Zenodo), a conference, a listed working-paper series (the
 * Explorer's rule for what makes a journal feed) or a missing source gives none.
 */
export function openAlexJournalId(work: OpenAlexWork | null | undefined) {
  const source = work?.primary_location?.source;
  if (source?.type !== 'journal') return undefined;
  const id = String(source.id || '').replace(/^https?:\/\/openalex\.org\//i, '');
  return /^S\d+$/.test(id) && !isListedWorkingPaperSeries(id) ? id : undefined;
}

/**
 * OpenAlex's own name for the journal `openAlexJournalId` gives, kept beside
 * the id so the reader can name the journal it links to (ENG-123). Absent without
 * the id: the work's `journal` text can be another provider's.
 */
export function openAlexJournalName(work: OpenAlexWork | null | undefined) {
  return openAlexJournalId(work) ? work?.primary_location?.source?.display_name?.trim() || undefined : undefined;
}

// PubMed Central and the rest of NCBI, as `isAIReadablePdfUrl` names them
// (`pmc.ncbi.nlm.nih.gov` and `*.ncbi.nlm.nih.gov`), in either scheme.
function isNcbiUrl(url: string) {
  return new URL(url).hostname.endsWith('.ncbi.nlm.nih.gov');
}

/**
 * The open PDF of a work: `open_access.oa_url` when it is, character for
 * character, the `pdf_url` of an open location; otherwise the first open
 * location's `pdf_url` outside NCBI. A doi.org link is never one.
 *
 * `oa_url` is the best open location's `pdf_url` or, when that location has
 * none, its landing page, which for a journal is the DOI: 13 of 40 open works
 * of 2025 sampled. Taken as the PDF, it sent the reader and MCP's `pdfUrl` to
 * a publisher's HTML page. A PMC `pdf_url` is kept only when OpenAlex chose it
 * as `oa_url`, as before: PMC answers anything but a browser with a 1.8 KB
 * HTML page (`getRewritablePdfUrl`), so a new one would offer a rewrite and a
 * relay that fail. The URL keeps the provider's scheme and spelling.
 */
function openAlexPdfUrl(work: OpenAlexWork) {
  const pdfs = (Array.isArray(work.locations) ? work.locations : []).flatMap(location => {
    const url = location?.is_oa === true ? location.pdf_url : undefined;
    return typeof url === 'string' && providerResourceUrl(url) && !linkedDoi(url) ? [url] : [];
  });
  const oaUrl = work.open_access?.oa_url;
  return oaUrl && pdfs.includes(oaUrl) ? oaUrl : pdfs.find(url => !isNcbiUrl(url));
}

function getReliableEnrichmentDoi(work: OpenAlexWork, arxivId: string) {
  const doi = normalizeDoi(work?.doi || work?.ids?.doi);
  if (!doi) return undefined;

  const canonicalArxivId = extractArxivId(doi);
  if (canonicalArxivId) return canonicalArxivId === arxivId ? doi : undefined;

  const hasPublishedLocation = (work?.locations || []).some(location => location?.is_published && location?.source);
  return work?.type !== 'preprint' || hasPublishedLocation ? doi : undefined;
}

function workInstitutions(work: OpenAlexWork) {
  return [...new Map((Array.isArray(work.authorships) ? work.authorships : [])
    .flatMap(authorship => authorship?.institutions || [])
    .filter(Boolean)
    .map(institution => [institution.id || institution.ror || institution.display_name, {
      id: institution.id,
      ror: institution.ror,
      displayName: institution.display_name,
    }])).values()];
}

export function mapOpenAlexEnrichmentWork(work: OpenAlexWork | null): { openAlexId: string; arxivId: string; enrichment: OpenAlexEnrichment } | null {
  if (!work || typeof work !== 'object') return null;
  const openAlexUrl = work.id || work.ids?.openalex || '';
  const openAlexId = String(openAlexUrl).split('/').pop();
  const arxivId = getArxivIdFromWork(work);
  if (!openAlexId) return null;
  const semanticTopics = usableOpenAlexConcepts(Array.isArray(work.concepts) && work.concepts.length > 0
    ? work.concepts
    : (work.topics || []));

  // Absent rather than empty when the work has no authorships: `merge` fills a
  // gap with this list, and an empty one would erase the authors a card is
  // already showing.
  const authorships = Array.isArray(work.authorships) ? work.authorships.slice(0, MAX_ENRICHMENT_AUTHORS) : [];
  const authors = authorships.length > 0
    ? authorships.map(authorship => {
      const { orcid } = authorIdentity(authorship?.author);
      return {
        name: authorship?.author?.display_name || 'Unknown',
        id: authorship?.author?.id || null,
        ...(orcid && { orcid }),
        ...(authorship?.institutions?.[0]?.display_name && { affiliation: authorship.institutions[0].display_name }),
      };
    })
    : undefined;
  const institutions = workInstitutions(work);

  const abstract = usableOpenAlexAbstract(work);
  return {
    openAlexId,
    arxivId,
    enrichment: {
      ...(authors ? { authors } : {}),
      ...(institutions.length > 0 ? { institutions } : {}),
      abstract,
      ...openAlexEvidence(work, abstract),
      concepts: semanticTopics,
      topics: work.topics || [],
      primaryTopic: work.primary_topic || null,
      citationCount: Number.isFinite(work.cited_by_count) ? work.cited_by_count! : 0,
      citationCountKnown: Number.isFinite(work.cited_by_count),
      related_works: work.related_works || [],
      publicationType: work.type || work.primary_location?.source?.type || 'preprint',
      publicationStatus: openAlexPublicationStatus(work),
      peerReviewed: openAlexPeerReviewed(work),
      workingPaper: openAlexIsWorkingPaper(work) || undefined,
      doi: arxivId
        ? getReliableEnrichmentDoi(work, arxivId)
        : (normalizeDoi(work.doi || work.ids?.doi) || undefined),
      pmid: normalizePmid(work.ids?.pmid) || undefined,
      journal: work.primary_location?.source?.display_name,
      venueId: openAlexJournalId(work),
      sourceName: openAlexJournalName(work),
      publisher: work.primary_location?.source?.host_organization_name,
      openAccess: work.open_access?.is_oa,
      pdfUrl: openAlexPdfUrl(work),
      landingPageUrl: work.primary_location?.landing_page_url,
    },
  };
}

/** The `sourceName` of a work whose source OpenAlex gives no name: not a name to show. */
export const UNNAMED_SOURCE = 'Unknown Journal';

/** A work as a card of its own, the shape the OpenAlex search and topic lanes show. */
export function mapOpenAlexWork(work: OpenAlexWork | null | undefined, provider = 'openalex_search'): Paper | null {
  if (!work || !work.id) return null;

  const doi = work.doi ? work.doi.replace('https://doi.org/', '') : null;
  const authors = (work.authorships || []).map(a => {
    const { orcid } = authorIdentity(a.author);
    return {
      name: a.author?.display_name || 'Unknown',
      id: a.author?.id,
      ...(orcid && { orcid }),
      affiliation: a.institutions?.[0]?.display_name || null,
    };
  });
  const institutions = workInstitutions(work);

  const abstract = usableOpenAlexAbstract(work) || 'No abstract available.';

  // A work without `open_access` says nothing about access: `accessStatusForPaper`
  // reads only an explicit `false` as a paywall.
  const isOpenAccess = typeof work.open_access?.is_oa === 'boolean' ? work.open_access.is_oa : undefined;
  const pdfUrl = openAlexPdfUrl(work) ?? null;
  // `work.doi` is the resolver followed by the DOI's raw characters, not a valid
  // URL: a browser drops a final `#` from it. Encode the bare DOI instead, and
  // keep the raw link only for a DOI the encoder refuses (`10.1000.10/123`).
  const landingPageUrl = work.primary_location?.landing_page_url || safeDoiUrl(doi) || work.doi || null;

  const sourceName = work.primary_location?.source?.display_name || UNNAMED_SOURCE;

  const semanticEntries = work.concepts?.length ? work.concepts : (work.topics || []);
  const conceptObjects = usableOpenAlexConcepts(semanticEntries);
  const concepts = conceptObjects.map(concept => concept.display_name);
  const publicationType = work.type || work.primary_location?.source?.type || 'article';
  const publicationStatus = openAlexPublicationStatus(work);

  return {
    id: work.id.replace('https://openalex.org/', 'openalex:'),
    sources: { primary: 'openalex', enrichedBy: [] },
    doi,
    arxivId: getArxivIdFromWork(work) || undefined,
    pmid: normalizePmid(work.ids?.pmid) || undefined,
    title: work.title || 'Untitled',
    abstract,
    ...openAlexEvidence(work, abstract),
    authors,
    institutions,
    publishedDate: work.publication_date,
    year: work.publication_year,
    sourceName,
    venueId: openAlexJournalId(work),
    sourceType: work.type === 'conference-paper' || work.type === 'proceedings-article' ? 'conference' : 'journal',
    publicationType,
    publicationStatus,
    peerReviewed: openAlexPeerReviewed(work),
    workingPaper: openAlexIsWorkingPaper(work) || undefined,
    openAccess: isOpenAccess,
    pdfUrl,
    landingPageUrl,
    citationsCount: work.cited_by_count || 0,
    citationCountKnown: Number.isFinite(work.cited_by_count),
    concepts: conceptObjects,
    topics: work.topics || [],
    primaryTopic: work.primary_topic || null,
    provider,
    categories: concepts,
    keywords: concepts,
    raw: work
  };
}

/** A work as the paper the public paper page and the Explorer show, built through `PaperBuilder`. */
export function formatOpenAlexWorkAsPaper(work: OpenAlexWork, includeTopics = false): Paper {
  // OpenAlex dates a work as a calendar day. The year is read from that text:
  // as a Date it is midnight UTC, still the previous year west of Greenwich on
  // 1 January, which is where OpenAlex files a work known only by its year.
  const date = work.publication_date || '';
  const published = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';

  const authors = work.authorships?.map(a => {
    const { orcid } = authorIdentity(a.author);
    return {
      name: a.author?.display_name || 'Unknown Author',
      id: a.author?.id,
      ...(orcid && { orcid }),
      ...(a.institutions?.[0]?.display_name && { affiliation: a.institutions[0].display_name }),
    };
  }) || [{ name: 'Unknown Author' }];
  const institutions = workInstitutions(work);
  const categories = usableOpenAlexConcepts(work.concepts).map(c => c.display_name);
  const openAlexId = work.id!.split('/').pop()!;
  const abstract = usableOpenAlexAbstract(work);
  
  return PaperBuilder.create({
    id: openAlexId,
    sources: { primary: 'openalex', enrichedBy: [] },
    title: work.title || 'No Title',
    abstract,
    ...openAlexEvidence(work, abstract),
    authors,
    institutions,
    year: Number(published.slice(0, 4)) || undefined,
    published,
    publicationType: work.type || work.primary_location?.source?.type || 'journal',
    publicationStatus: openAlexPublicationStatus(work),
    peerReviewed: openAlexPeerReviewed(work),
    workingPaper: openAlexIsWorkingPaper(work) || undefined,
    openAccess: work.open_access?.is_oa,
    pdfUrl: openAlexPdfUrl(work),
    landingPageUrl: work.primary_location?.landing_page_url || work.id,
    doi: work.doi,
    arxivId: getArxivIdFromWork(work) || undefined,
    pmid: normalizePmid(work.ids?.pmid) || undefined,
    journal: work.primary_location?.source?.display_name,
    venueId: openAlexJournalId(work),
    sourceName: openAlexJournalName(work),
    publisher: work.primary_location?.source?.host_organization_name,
    citationCount: work.cited_by_count || 0,
    citationCountKnown: Number.isFinite(work.cited_by_count),
    concepts: work.concepts || [],
    categories: categories,
    keywords: categories,
    // The work's branch of science, kept because `categories` above is a list
    // of concept names — "Toric code", "The Imaginary" — and a concept is not a
    // field. Without this the Explorer's rows had nothing to take a field
    // colour from and every one of them rendered in the brand ink, while the
    // same paper in the feed, which arrives with an arXiv category, rendered in
    // its own. `areaAccentForPaper` reads it when there is no arXiv id to go on.
    primaryTopic: work.primary_topic || null,
    topics: includeTopics ? work.topics : undefined,
  });
}
