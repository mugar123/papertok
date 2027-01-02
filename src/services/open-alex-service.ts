import type { OpenAlexWork, OpenAlexPage, OpenAlexAuthor, OpenAlexInstitution, OpenAlexJournal, OpenAlexTopic } from './adapters/open-alex-types.ts';
import type { OpenAlexJsonOptions, OpenAlexRequestOptions } from './open-alex-client.ts';
import type { OpenAlexEnrichment } from '../utils/open-alex-work.ts';
import type { Paper } from '../models/paper.ts';

type Enrichment = OpenAlexEnrichment;
type Entity = OpenAlexAuthor | OpenAlexInstitution | OpenAlexTopic;
type RequestOptions = { language?: string; signal?: AbortSignal | null; throwOnError?: boolean; timeoutMs?: number; limit?: number; typeahead?: boolean };
type EnrichmentOptions = RequestOptions & { retries?: number; onRequestFailed?: (ids: string[], error: unknown) => void };
type InstitutionProminence = Pick<OpenAlexInstitution, 'ror' | 'works_count' | 'cited_by_count' | 'summary_stats'>;
type InstitutionOptions = RequestOptions & { openAlexJson?: (url: string, options: OpenAlexJsonOptions<OpenAlexPage<InstitutionProminence>>) => Promise<OpenAlexPage<InstitutionProminence>> };
type WorksFilters = { peerReviewed?: boolean; category?: string; dateRange?: string; year?: number | null };
type ImpactPeriod = ReturnType<typeof getRecentImpactPeriod>;
// One work by id, or the one-work list a DOI with no path id is asked for as.
type OpenAlexWorkOrPage = OpenAlexWork | OpenAlexPage<OpenAlexWork>;
export type RecentImpact = Partial<ReturnType<typeof calculateEntityRecentImpact>> & {
  available: boolean; sampleSize: number; minimumSampleSize: number;
  entityType?: string; openAlexId?: string; period: ImpactPeriod; source: string; sampled?: boolean;
  sampleAttempts?: number; cacheStatus?: string; cachedAt?: number; stale?: boolean; rateLimited?: boolean; reason?: string;
};

/**
 * OpenAlex API Service
 * Handles semantic enrichment, concept extraction, and citation graphs.
 */

import { openAlexTypeaheadExpression } from './open-alex-search-query.ts';
import { authorIdentity, mergeAuthorIdentities } from '../utils/paper-author-identities.ts';
import { mergeWorkInstitutions } from '../utils/paper-institutions.ts';
import { CATEGORIES } from '../data/category-taxonomy.ts';
import { areaKeyForCategory } from '../utils/area-accent.ts';
import { openAlexLabelFilterForArea } from '../data/open-alex-areas.ts';
import { OPENALEX_PEER_REVIEWED_FILTER, isListedWorkingPaperSeries } from '../utils/publication-status.ts';
import { matchesAuthorName } from '../utils/author-name-match.ts';
import { paperReferenceFor } from '../utils/explorer-paths.ts';
import { normalizeDoi as normalizePublicDoi } from '../utils/public-navigation.ts';
import { withEnforcedDeadline, withRequestDeadline } from '../utils/request-deadline.ts';
import { createSessionCache } from '../utils/session-cache.ts';
import {
  applyInstitutionWorksFallback,
  calculateEntityRecentImpact,
  getRecentImpactConfig,
  getRecentImpactPeriod,
} from '../utils/entity-metadata.ts';
import { MAX_ENRICHMENT_AUTHORS, OPENALEX_ENRICHMENT_SELECT, OPENALEX_WORK_SEARCH_FIELDS, doiPathId, formatOpenAlexWorkAsPaper, mapOpenAlexEnrichmentWork } from '../utils/open-alex-work.ts';
import {
  getRorInstitution,
  peekRorInstitution,
  mergeInstitutionWithRor,
  normalizeRorId,
  resolveRorInstitution,
  searchRorInstitutions,
} from './ror-service.ts';
import { isDesktop } from './desktop.ts';
import {
  getInstitutionAuthorsFromCrossref,
  getInstitutionWorksFromCrossref,
} from './crossref-institution-service.ts';
import {
  isOpenAlexRateLimitError,
  openAlexFetch,
  openAlexJson,
  readOpenAlexPersistent,
  writeOpenAlexPersistent,
} from './open-alex-client.ts';
import {
  filterRelevantSearchResults,
  institutionProminenceWeight,
  institutionSearchValues,
  normalizeSearchText,
  scoreSearchMatch,
  authorSearchValues,
} from '../utils/search-relevance.ts';

const CACHE = createSessionCache<Enrichment>({ maxEntries: 500 });
const enrichmentChanges = new EventTarget();
const RECENT_IMPACT_CACHE = createSessionCache<{ data: RecentImpact; savedAt: number }>({ maxEntries: 256 });
const ENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ENTITY_STALE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IMPACT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const IMPACT_INSUFFICIENT_TTL_MS = 60 * 60 * 1000;
const IMPACT_STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ENRICHMENT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ENTITY_WORKS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// OpenAlex ORs *values* of one filter, not filters. `openalex:W1|openalex:W2`
// is refused with «It looks like you're trying to do an OR query between filters
// and it's not supported», so the key goes once and the ids are joined. This
// used to be written out by hand at each call site, and the two copies drifted:
// one of them had always been returning 400.
export function buildOpenAlexIdFilter(ids: unknown) {
  const values = [...new Set((Array.isArray(ids) ? ids : [])
    .map(id => String(id || '').trim())
    .filter(Boolean))];
  return values.length > 0 ? `openalex:${encodeURIComponent(values.join('|'))}` : '';
}

/**
 * Exported for its regression test, which needs a deadline short enough to wait
 * for: the real one is eight seconds.
 *
 * The OpenAlex branch has been covering its body read since `openAlexClient`
 * started buffering inside the deadline. This one hands the response back
 * unread, so it needs the deadline to outlive the call the same way.
 */
export async function fetchWithTimeout(url: string | URL, timeoutMs = 8000, retries?: number, { priority = false }: { priority?: boolean } = {}) {
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    // Let fetch report malformed URLs consistently.
  }

  if (hostname === 'api.openalex.org') {
    return openAlexFetch(url, { timeoutMs, retries, cacheTtlMs: 5 * 60 * 1000, priority });
  }

  return fetch(url, withRequestDeadline({}, timeoutMs));
}

async function enrichInstitutionWithRor(institution: OpenAlexInstitution | null, prefetchedRor: OpenAlexInstitution | null = null) {
  if (!institution) return prefetchedRor;
  const rorInstitution = prefetchedRor || (institution.ror
    ? await getRorInstitution(institution.ror).catch(() => null)
    : null);
  return mergeInstitutionWithRor(institution, rorInstitution);
}

/**
 * Fetch OpenAlex enrichment data for a batch of arXiv IDs.
 * @param {string[]} arxivIds 
 * @param {{ timeoutMs?: number }} options
 * @returns {Promise<Object>} Map of { arxivId: { concepts, cited_by_count, related_works } }
 */
export function isOpenAlexEnrichmentId(id: unknown): boolean {
  const raw = String(id || '').trim();
  // A DOI is taken whole: stripping a trailing `v<n>` the way an arXiv id needs
  // would corrupt one that legitimately ends that way.
  if (/^doi:10\.\d{4,9}\/\S+$/i.test(raw)) return true;
  const value = raw.replace(/v\d+$/, '');
  return /^\d{4}\.\d{4,5}$/.test(value)
    || /^[a-z][a-z.-]+\/\d{7}$/i.test(value)
    || /^(?:openalex:|https:\/\/openalex\.org\/)?W\d+$/i.test(value);
}

// Reuse semantic/citation signals across sessions so a temporary outage does
// not erase recommendation quality for papers the user has already encountered.
export function cachedEnrichment(id: string) {
  const existing = CACHE.get(id);
  if (existing !== undefined) return existing;
  // Earlier patches omitted author ORCIDs, work institutions and affiliations.
  const persisted = readOpenAlexPersistent<Enrichment>(`enrichment:v3:${id}`, ENRICHMENT_CACHE_TTL_MS);
  if (persisted && !persisted.stale) {
    CACHE.set(id, persisted.data);
    return persisted.data;
  }
  return undefined;
}

// Only the reader follows the latest byline for a work. Each feed entry keeps
// the citation and publication evidence returned for its own identifier.
export function enrichmentStore(id: string, fallback: string) {
  for (const key of [id, fallback]) {
    if (!key) continue;
    const entry = cachedEnrichment(key);
    if (entry?.openAlexId) cachedEnrichment(`openalex:${entry.openAlexId}`);
  }
  return {
    snapshot() {
      const entry = CACHE.get(id) ?? CACHE.get(fallback);
      return entry?.openAlexId ? CACHE.get(`openalex:${entry.openAlexId}`) ?? entry : entry;
    },
    subscribe(listener: () => void) {
      if (!id) return () => {};
      enrichmentChanges.addEventListener('change', listener);
      return () => enrichmentChanges.removeEventListener('change', listener);
    },
  };
}

function authorIds(authors: Paper['authors']) {
  return authors.flatMap(author => {
    const { id, orcid } = authorIdentity(author);
    return [id, orcid].filter((value): value is string => Boolean(value));
  });
}

function mergeWorkAuthors(known: Paper['authors'], incoming: Paper['authors']) {
  const identities = new Set(authorIds(incoming));
  if (authorIds(known).every(id => identities.has(id))) return incoming;

  // A partial byline can still identify authors omitted by the first response.
  const authors = mergeAuthorIdentities(known, incoming);
  const retained = new Set(authorIds(authors));
  const additions = incoming.filter(author => {
    if (typeof author === 'string') return false;
    const ids = authorIds([author]);
    if (!ids.length || ids.some(id => retained.has(id))) return false;
    return !authors.some(existing => matchesAuthorName(
      typeof existing === 'string' ? existing : existing.fullName || existing.name,
      author.fullName || author.name,
    ));
  });
  return additions.length ? [...authors, ...additions].slice(0, MAX_ENRICHMENT_AUTHORS) : authors;
}

// One work's enrichment, cached under every id the feed may look it up by,
// and returned keyed by those ids.
function rememberEnrichment(work: OpenAlexWork, mapped = mapOpenAlexEnrichmentWork(work)) {
  const remembered: Record<string, Enrichment> = {};
  if (!mapped) return remembered;
  const { arxivId, openAlexId, enrichment } = mapped;
  // The other batch can have arrived via a different alias, even in a previous session.
  const previous = cachedEnrichment(`openalex:${openAlexId}`);
  enrichment.openAlexId = openAlexId;
  if (previous?.institutions) {
    enrichment.institutions = enrichment.institutions
      ? mergeWorkInstitutions(previous.institutions, enrichment.institutions)
      : previous.institutions;
  }
  if (previous?.authors) {
    enrichment.authors = enrichment.authors
      ? mergeWorkAuthors(previous.authors, enrichment.authors) : previous.authors;
  }
  const remember = (id: string) => {
    CACHE.set(id, enrichment);
    writeOpenAlexPersistent(`enrichment:v3:${id}`, enrichment);
    remembered[id] = enrichment;
  };

  if (arxivId) remember(arxivId);
  // OpenAlex answers with the DOI lowercased and prefixed; the feed
  // looks the paper up by the same id it asked with, so both sides
  // are normalized the same way.
  const workDoi = String(work.doi || work.ids?.doi || '')
    .trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '');
  if (workDoi) remember(`doi:${workDoi}`);
  remember(`openalex:${openAlexId}`);
  enrichmentChanges.dispatchEvent(new Event('change'));
  return remembered;
}

/**
 * Whether `enrichPapersBatch` would answer this arXiv id from this browser's
 * cache, without a request.
 */
export function hasCachedEnrichment(arxivId: string) {
  return Boolean(cachedEnrichment(arxivId.replace(/^arxiv:/i, '').replace(/v\d+$/, '')));
}

/**
 * A work missing from the result may be one OpenAlex does not have, or one
 * whose request failed. `onRequestFailed` tells them apart: it is called once
 * per failed request (network error, timeout, refusal, non-OK status or
 * unreadable body) with the ids it asked, normalized as the result's keys are
 * (a `doi:` id lowercased, an arXiv id without prefix or version), and the
 * error when there was one.
 */
export async function enrichPapersBatch(arxivIds: string[], options: EnrichmentOptions = {}) {
  const validIds = [...new Set((Array.isArray(arxivIds) ? arxivIds : [])
    .filter(id => typeof id === 'string' && id.trim() !== '')
    .map(id => {
      if (/^doi:/i.test(id)) return `doi:${id.slice(4).toLowerCase()}`;
      const pure = id.startsWith('arxiv:') ? id.split(':')[1] : id;
      return pure.replace(/v\d+$/, '');
    })
    .filter(isOpenAlexEnrichmentId))];
    
  const result: Record<string, Enrichment> = {};
  const toFetch: string[] = [];

  validIds.forEach(id => {
    const cached = cachedEnrichment(id);
    if (cached !== undefined) result[id] = cached;
    else toFetch.push(id);
  });
  
  if (toFetch.length === 0) return result;

  // Separate OpenAlex IDs and ArXiv IDs, each kept as the caller's
  // normalized id so a failed request can name the ids it asked.
  const openAlexIds: string[] = [];
  const arxivIdsOnly: string[] = [];
  const doisOnly: string[] = [];
  
  toFetch.forEach(id => {
    if (/^doi:/i.test(id)) {
      doisOnly.push(id);
    } else if (id.startsWith('openalex:') || id.startsWith('https://openalex.org/') || /^W\d+$/.test(id)) {
      openAlexIds.push(id);
    } else {
      arxivIdsOnly.push(id);
    }
  });

  const fetchChunk = async (filterParam: string, chunkIds: string[]) => {
    const fail = (error?: unknown) => options.onRequestFailed?.(chunkIds, error);
    const url = `https://api.openalex.org/works?filter=${filterParam}&per_page=50&select=${OPENALEX_ENRICHMENT_SELECT}`;
    let response = null;
    let primaryFailed = false;
    let directError: unknown = null;
    try {
      response = await fetchWithTimeout(url, options.timeoutMs ?? 10000, options.retries);
      if (!response || !response.ok) primaryFailed = true;
    } catch (error) {
      directError = error;
      primaryFailed = true;
    }
    
    // There used to be a cascade through corsproxy.io and allorigins here. Both
    // are gone -- corsproxy.io now answers "Server-side requests are not allowed
    // on your plan" and allorigins returns a 520 -- and the Worker route makes
    // them pointless anyway, since it is same-origin and holds the credential.
    // A failure is a failure: the caller keeps whatever the cache already had.
    if (primaryFailed) {
      if (directError && !isOpenAlexRateLimitError(directError)) {
        console.warn('OpenAlex enrichment failed', directError);
      }
      fail(directError ?? undefined);
      return;
    }

    try {
      if (response && response.ok) {
        const data = await response.json() as OpenAlexPage<OpenAlexWork>;
        if (data && data.results) {
          data.results.forEach(work => Object.assign(result, rememberEnrichment(work)));
        } else {
          fail();
        }
      }
    } catch (e) {
      console.error("Enrichment processing failed", e);
      fail(e);
    }
  };

  // Run independent chunks concurrently. The shared OpenAlex client still caps
  // concurrency, while a slow chunk no longer consumes the whole feed budget.
  const CHUNK_SIZE = 20;
  const chunkRequests = [];
  for (let i = 0; i < arxivIdsOnly.length; i += CHUNK_SIZE) {
    const chunk = arxivIdsOnly.slice(i, i + CHUNK_SIZE);
    const filterIds = chunk.flatMap(id => {
       const cleanId = id.replace(/v\d+$/, '');
       return [`http://arxiv.org/abs/${cleanId}`, `https://arxiv.org/abs/${cleanId}`];
    }).join('|');
    chunkRequests.push(fetchChunk(`locations.landing_page_url:${encodeURIComponent(filterIds)}`, chunk));
  }

  for (let i = 0; i < openAlexIds.length; i += CHUNK_SIZE) {
    const chunk = openAlexIds.slice(i, i + CHUNK_SIZE);
    const workIds = chunk.map(id => id.replace('openalex:', '').replace('https://openalex.org/', ''));
    chunkRequests.push(fetchChunk(buildOpenAlexIdFilter(workIds), chunk));
  }

  for (let i = 0; i < doisOnly.length; i += CHUNK_SIZE) {
    const chunk = doisOnly.slice(i, i + CHUNK_SIZE);
    chunkRequests.push(fetchChunk(`doi:${encodeURIComponent(chunk.map(id => id.slice(4)).join('|'))}`, chunk));
  }

  await Promise.all(chunkRequests);

  return result;
}

async function getAuthorProfile(authorName: string, nameOnlyLink = false): Promise<OpenAlexAuthor | null> {
  if (!authorName) return null;
  const cleanName = encodeURIComponent(authorName.trim());
  const url = `https://api.openalex.org/authors?search=${cleanName}`;
  
  try {
    const response = await fetchWithTimeout(url, 10000);
    if (!response.ok) return null;
    
    const data = await response.json() as OpenAlexPage<OpenAlexAuthor>;
    if (data && data.results && data.results.length > 0) {
      let bestAuthor = data.results.find(author => matchesAuthorName(authorName, author.display_name));
      // A name-only link can use a unique full spelling outside the Latin matcher.
      // Keep paper links on their existing authorship and byline search paths.
      if (!bestAuthor && nameOnlyLink && /\p{L}/u.test(authorName)) {
        const name = authorName.trim().normalize().toLowerCase();
        const matches = data.results.filter(author => author.display_name?.normalize().toLowerCase() === name);
        if (matches.length === 1) bestAuthor = matches[0];
      }

      if (!bestAuthor) return null;
      
      return {
        id: bestAuthor.id,
        display_name: bestAuthor.display_name,
        works_count: bestAuthor.works_count || 0,
        cited_by_count: bestAuthor.cited_by_count || 0,
        h_index: bestAuthor.summary_stats ? bestAuthor.summary_stats.h_index : 0,
        orcid: bestAuthor.orcid || null,
        institution: (bestAuthor.last_known_institutions && bestAuthor.last_known_institutions.length > 0) 
            ? bestAuthor.last_known_institutions[0].display_name 
            : null,
        concepts: bestAuthor.x_concepts ? bestAuthor.x_concepts.slice(0, 5) : []
      };
    }
  } catch {
    // Get author profile failed
  }
  return null;
}

export async function getAuthorProfileByOrcid(orcidId: string) {
  const cleanOrcid = orcidId?.match(/\b\d{4}-\d{4}-\d{4}-\d{3}[\dX]\b/i)?.[0]?.toUpperCase();
  if (!cleanOrcid) return null;

  const url = `https://api.openalex.org/authors?filter=orcid:${encodeURIComponent(cleanOrcid)}&per-page=1`;
  try {
    const response = await fetchWithTimeout(url, 10000);
    if (!response.ok) return null;
    const data = await response.json() as OpenAlexPage<OpenAlexAuthor>;
    return data.results?.[0] || null;
  } catch (err) {
    console.error(`OpenAlex ORCID lookup failed for ${cleanOrcid}`, err);
    return null;
  }
}

// The OpenAlex work a paper reference names: the DOI or PMID as OpenAlex
// indexes them, an arXiv id through its DataCite DOI. A PubMed paper's
// `pmid:` id used to be glued onto the arXiv prefix
// (`works/doi:10.48550/arxiv.pmid:42774036`), which can only 404.
function workUrlForReference(reference: ReturnType<typeof paperReferenceFor>) {
  if (!reference) return '';
  if (reference.type === 'openalex') return `https://api.openalex.org/works/${reference.value}`;
  if (reference.type === 'doi') {
    const id = doiPathId(reference.value);
    return id ? `https://api.openalex.org/works/${id}` : '';
  }
  if (reference.type === 'pmid') return `https://api.openalex.org/works/pmid:${reference.value}`;
  return `https://api.openalex.org/works/doi:10.48550/arxiv.${reference.value.replace(/v\d+$/, '')}`;
}

/**
 * The author a name names on a given paper, found through that paper's own
 * authorships on OpenAlex. `paperRef` is a paper reference
 * (`openalex:W…`, `doi:…`, `pmid:…`, `arxiv:…`, or a bare arXiv id for older links).
 *
 * A profile the paper confirms comes back `verified: true`; one found only by
 * the name (or the stub when nothing matched) does not, because a name is
 * shared: "Wei Zhang" is 11,284 OpenAlex entities (audit 2026-09-23).
 * @param {string} authorName
 * @param {string} paperRef
 * @returns {Promise<Object|null>}
 */
export async function getAuthorProfileExact(authorName: string, paperRef: string | null): Promise<OpenAlexAuthor | null> {
  if (!authorName) return null;

  const reference = paperReferenceFor(paperRef);
  // Without a paper, the name search is all there is.
  if (!reference) return getAuthorProfile(authorName, true);

  // The name search starts NOW rather than third in line. For a paper OpenAlex
  // has not indexed -- 51 of 56 slow author links on a feed page measured
  // 2026-09-07 -- the work lookup below can only 404, and running the search
  // behind it turned one round trip into three. The authorship match still
  // wins whenever the paper can supply one: "A. M. Gavrilik" is three
  // different entities in OpenAlex, and only the paper says which.
  const byName = getAuthorProfile(authorName).catch(() => null);

  try {
    // There used to be a standby `works?filter=doi:` here for when OpenAlex
    // "drops pseudo-DOIs". Measured over 8 indexed papers it rescued none, and
    // in 2 it was strictly worse -- the direct lookup found the work and the
    // filter returned nothing -- so it was pure latency in front of the search
    // that could actually answer.
    const workUrl = workUrlForReference(reference);
    if (!workUrl) return byName;
    const workResponse = await fetchWithTimeout(workUrl, 8000).catch(() => null);

    if (workResponse && workResponse.ok) {
      const workData = await workResponse.json() as OpenAlexWork;

      if (workData.authorships) {
        // The authorship the requested name is: by OpenAlex's spelling of the
        // author, or by the byline as the paper printed it (`raw_author_name`,
        // which for a PubMed record is the same "Li WN" the card shows).
        // Only one may match: a short byline can fit two authors of the same
        // paper ("Zhang W" is both Wei and Wen Zhang), and then the paper does
        // not say which one was clicked (review of 2026-09-25).
        const matching = workData.authorships.filter((authorship) => {
          const authorDisplayName = authorship.author?.display_name;
          if (!authorDisplayName) return false;
          return matchesAuthorName(authorName, authorDisplayName)
            || Boolean(authorship.raw_author_name && matchesAuthorName(authorName, authorship.raw_author_name));
        });
        const bestMatch = matching.length === 1 ? matching[0].author : null;

        // With the exact author ID, fetch their profile for H-index etc.
        // An authorship names its author as `https://openalex.org/A…`, the
        // website, not the API: fetched as given it went around the relay to a
        // page that is not JSON, and every "exact" match fell through to the
        // name search. The API address of the same author is built instead.
        const authorKey = String(bestMatch?.id || '').match(/A\d+$/i)?.[0]?.toUpperCase();
        if (bestMatch && authorKey) {
           const author = await fetchWithTimeout(`https://api.openalex.org/authors/${authorKey}`, 10000)
             .then(response => response.ok ? response.json() as Promise<OpenAlexAuthor> : null)
             .catch(() => null);
           if (author) {
              return {
                id: author.id,
                display_name: author.display_name,
                works_count: author.works_count || 0,
                cited_by_count: author.cited_by_count || 0,
                h_index: author.summary_stats ? author.summary_stats.h_index : 0,
                orcid: author.orcid || null,
                institution: (author.last_known_institutions && author.last_known_institutions.length > 0)
                    ? author.last_known_institutions[0].display_name
                    : null,
                ...(author.last_known_institutions && { last_known_institutions: author.last_known_institutions }),
                ...(author.affiliations && { affiliations: author.affiliations }),
                concepts: author.x_concepts ? author.x_concepts.slice(0, 5) : [],
                verified: true,
              };
           }
           // The paper establishes identity even when optional profile details are unavailable.
           return {
             id: `https://openalex.org/${authorKey}`,
             display_name: bestMatch.display_name || authorName,
             works_count: null,
             cited_by_count: null,
             h_index: null,
             verified: true,
           };
        }
        // The work named them but OpenAlex never linked an id to that
        // authorship. The search already in flight — from the name the reader
        // clicked, the card's spelling — is tried first because it is already
        // out; if it misses, the work's own spelling of the name is the better
        // query (78cb22d deleted this second search; the 2026-09-09 review put
        // it back: "N. Cuello" misses where "Nicolás Cuello" does not).
        if (bestMatch && bestMatch.display_name) {
          const fromCard = await byName;
          if (fromCard) return fromCard;
          const fromWork = await getAuthorProfile(bestMatch.display_name).catch(() => null);
          if (fromWork) return fromWork;
        }
      }
    }
  } catch {
    // Whatever the work lookup did, the search below is what answers.
  }

  const fallbackProfile = await byName;
  if (fallbackProfile) return fallbackProfile;

  return {
    id: `stub-${authorName.replace(/\s+/g, '-')}`,
    display_name: authorName,
    works_count: null,
    cited_by_count: null,
    h_index: null,
    institution: null,
    concepts: []
  };
}

/**
 * Search authors by name and return a list of matches.
 * @param {string} query 
 * @returns {Promise<Array>}
 */
/**
 * Collapse duplicate author entries returned by OpenAlex. The API often yields
 * several fragmented records for the same researcher (same name, frequently with
 * an unknown institution and no ORCID). Sharing a name alone does not prove
 * identity, so two records only merge when nothing contradicts it: records with
 * DIFFERENT ORCIDs or DIFFERENT institutions are kept apart as distinct people.
 * The merged entry keeps the richest profile and back-fills missing identity
 * fields from the weaker fragment.
 * @param {Array} authors
 * @returns {Array}
 */
export function dedupeAuthors<T extends OpenAlexAuthor>(authors: T[]): T[] {
  const normalize = (value: string | null | undefined) => (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Higher score = the more prominent / canonical profile. Research output is the
  // primary signal; identity fields (ORCID, institution) are back-filled below.
  const score = (author: T) => (author.works_count || 0) * 1e6
    + (author.cited_by_count || 0);

  const conflicts = (a: T, b: T) => (
    (a.orcid && b.orcid && a.orcid !== b.orcid)
    || (a.institution && b.institution && normalize(a.institution) !== normalize(b.institution))
  );

  // Same name can hold several genuinely distinct people, so each name maps to a
  // LIST of identity clusters instead of a single winner.
  const clustersByName = new Map<string, Array<{ author: T }>>();
  const ordered: Array<{ author: T }> = [];
  for (const author of authors) {
    const key = normalize(author.display_name);
    if (!key) continue;
    const clusters = clustersByName.get(key) || [];
    if (!clustersByName.has(key)) clustersByName.set(key, clusters);

    const compatible = clusters.find(cluster => !conflicts(cluster.author, author));
    if (!compatible) {
      const cluster = { author };
      clusters.push(cluster);
      ordered.push(cluster);
      continue;
    }

    const winner = score(author) >= score(compatible.author) ? author : compatible.author;
    const loser = winner === author ? compatible.author : author;
    // Preserve identity fields the stronger record is missing.
    if (!winner.institution && loser.institution) winner.institution = loser.institution;
    if (!winner.institutionData && loser.institutionData) winner.institutionData = loser.institutionData;
    if (!winner.orcid && loser.orcid) winner.orcid = loser.orcid;
    compatible.author = winner;
  }

  return ordered.map(cluster => cluster.author);
}

const AUTHOR_INSTITUTION_LOOKUPS = createSessionCache<OpenAlexInstitution | null>({ maxEntries: 500 });
const AUTHOR_INSTITUTION_IN_FLIGHT = new Map<string, Promise<OpenAlexInstitution | null>>();

function settleAuthorInstitutionLookup<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;

  return new Promise<T | null>(resolve => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | null | undefined = null;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId!);
      resolve(value);
    };
    timeoutId = setTimeout(() => finish(null), timeoutMs);

    promise.then(finish).catch(() => finish(null));
  });
}

/**
 * Attach ROR's localized labels to an author institution without changing its
 * OpenAlex identity or canonical display name.
 */
export async function enrichAuthorInstitutionLocalization<T extends OpenAlexAuthor | null | undefined>(author: T, { timeoutMs = 1800 } = {}) {
  if (!author) return author;

  const sourceInstitution = author.institutionData
    || author.last_known_institutions?.[0]
    || (author.institution ? { display_name: author.institution } : null);
  if (!sourceInstitution) return author;

  const existingNames = sourceInstitution.localized_names || sourceInstitution.localizedNames || {};
  if (existingNames.en) {
    return { ...author, institutionData: sourceInstitution };
  }

  const lookupKey = sourceInstitution.ror
    || sourceInstitution.id
    || String(sourceInstitution.display_name || '').trim().toLowerCase();
  if (!lookupKey) return { ...author, institutionData: sourceInstitution };

  let rorInstitution = AUTHOR_INSTITUTION_LOOKUPS.get(lookupKey);
  if (rorInstitution === undefined) {
    let lookup = AUTHOR_INSTITUTION_IN_FLIGHT.get(lookupKey);
    if (!lookup) {
      lookup = (sourceInstitution.ror
        ? getRorInstitution(sourceInstitution.ror).catch(() => null)
        : resolveRorInstitution({ name: sourceInstitution.display_name }).catch(() => null)
      ).then(resolved => {
        AUTHOR_INSTITUTION_LOOKUPS.set(lookupKey, resolved);
        return resolved;
      }).finally(() => {
        if (AUTHOR_INSTITUTION_IN_FLIGHT.get(lookupKey) === lookup) {
          AUTHOR_INSTITUTION_IN_FLIGHT.delete(lookupKey);
        }
      });
      AUTHOR_INSTITUTION_IN_FLIGHT.set(lookupKey, lookup);
    }
    rorInstitution = await settleAuthorInstitutionLookup(lookup, timeoutMs);
  }
  const localizedNames = rorInstitution?.localized_names || {};
  const localizedInstitution = {
    ...sourceInstitution,
    localized_names: { ...existingNames, ...localizedNames },
    ror: sourceInstitution.ror || rorInstitution?.ror,
  };

  const lastKnownInstitutions = Array.isArray(author.last_known_institutions)
    ? [localizedInstitution, ...author.last_known_institutions.slice(1)]
    : author.last_known_institutions;

  return {
    ...author,
    institutionData: localizedInstitution,
    last_known_institutions: lastKnownInstitutions,
  };
}

/**
 * The author index holds every namesake but takes no fuzzy or prefix
 * operators; work bylines take both, but a page of them sorted by citations
 * keeps only the most cited namesakes (ENG-130). So the index answers first
 * and bylines only recover a typo or an unfinished name it cannot match.
 */
async function searchAuthorSuggestions(query: string, options: RequestOptions): Promise<OpenAlexAuthor[]> {
  const { signal } = withEnforcedDeadline({ signal: options.signal }, 5000);
  const relevant = (authors: OpenAlexAuthor[]) => filterRelevantSearchResults(query, authors, authorSearchValues, { minimumScore: 80 }).slice(0, 10);
  try {
    const indexed = relevant(await searchAuthorIndex(query, { signal }));
    if (indexed.length > 0) return indexed;
    signal.throwIfAborted();
    const expression = openAlexTypeaheadExpression(query);
    return expression ? relevant(await searchAuthorBylines(expression, signal)) : [];
  } catch (error) {
    if (options.throwOnError) throw error;
    return [];
  }
}

export async function searchAuthorIndex(query: string, options: Pick<OpenAlexRequestOptions, 'signal' | 'finishOnceSent'>): Promise<OpenAlexAuthor[]> {
  const url = new URL('https://api.openalex.org/authors');
  // OpenAlex reads | as OR and an uppercase AND, OR or NOT as an operator;
  // without them, case and spacing do not change the answer, so variants
  // share one cached URL.
  url.searchParams.set('search', query.replaceAll('|', ' ').replace(/\s+/g, ' ').trim().toLowerCase());
  // OpenAlex ranks "Teresa Martín González" above a Teresa Martín, who came
  // 72nd of 402. A hundred candidates cost the same single search and let
  // the name score bring exact namesakes forward.
  url.searchParams.set('per-page', '100');
  // No orcid: the palette links a row by ORCID when it has one, and ORCID
  // lookups can land on another split profile than the row the reader chose.
  url.searchParams.set('select', 'id,display_name,works_count,cited_by_count,last_known_institutions');
  const data = await openAlexJson<OpenAlexPage<OpenAlexAuthor>>(url.toString(), {
    timeoutMs: 5000, retries: 0, cacheTtlMs: 10 * 60 * 1000, ...options, priority: true,
  });
  return (data.results || []).filter(author => author.id && author.display_name).map(author => {
    const institution = author.last_known_institutions?.[0];
    return {
      id: author.id, display_name: author.display_name,
      institution: institution?.display_name || null,
      institutionData: institution,
      works_count: author.works_count ?? null, cited_by_count: author.cited_by_count ?? null,
    };
  });
}

async function searchAuthorBylines(expression: string, signal: AbortSignal): Promise<OpenAlexAuthor[]> {
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('filter', `raw_author_name.search:${expression}`);
  url.searchParams.set('per-page', '25');
  url.searchParams.set('select', 'id,authorships');
  // A short exact surname can otherwise fill the page with fuzzy first names
  // before a well-established surname completion reaches the client.
  url.searchParams.set('sort', 'cited_by_count:desc');
  const data = await openAlexJson<OpenAlexPage<OpenAlexWork>>(url.toString(), {
    timeoutMs: 5000, retries: 0, cacheTtlMs: 10 * 60 * 1000, signal, priority: true,
  });
  const authors = new Map<string, OpenAlexAuthor>();
  for (const work of data.results || []) {
    for (const authorship of work.authorships || []) {
      const author = authorship.author;
      if (!author?.id || !author.display_name || authors.has(author.id)) continue;
      const institution = authorship.institutions?.[0];
      authors.set(author.id, {
        id: author.id, display_name: author.display_name,
        institution: institution?.display_name || null,
        institutionData: institution,
        works_count: null, cited_by_count: null,
      });
    }
  }
  return [...authors.values()];
}

export async function searchAuthors(query: string, options: RequestOptions = {}) {
  if (!query) return [];
  const normalizedQuery = query.trim();
  if (options.typeahead) return searchAuthorSuggestions(normalizedQuery, options);
  const url = `https://api.openalex.org/authors?search=${encodeURIComponent(normalizedQuery)}&per-page=10`;
  try {
    const data = await openAlexJson<OpenAlexPage<OpenAlexAuthor>>(url, {
      timeoutMs: 7000,
      // A search the relay reserves ten list calls for, on every miss: asked
      // again after a 5xx it would reserve them again, for the same outage.
      retries: 0,
      cacheTtlMs: 10 * 60 * 1000,
      staleIfError: true,
      persistentKey: `author-search:${normalizedQuery.toLowerCase()}`,
      persistentTtlMs: 24 * 60 * 60 * 1000,
      signal: options.signal,
    });

    const authors = (data?.results || []).map(author => ({
      id: author.id,
      display_name: author.display_name,
      works_count: author.works_count || 0,
      cited_by_count: author.cited_by_count || 0,
      h_index: author.summary_stats?.h_index || 0,
      orcid: author.orcid || null,
      institution: author.last_known_institutions?.[0]?.display_name || null,
      concepts: (author.x_concepts || []).slice(0, 5),
    })).filter(author => author.id && author.display_name);

    return dedupeAuthors(authors);
  } catch (error) {
    if (options.throwOnError) throw error;
    // Search authors failed
  }
  return [];
}

/** A row of OpenAlex's source autocomplete: `hint` is the host organization's name. */
type JournalAutocompleteRow = { id?: string; display_name?: string; hint?: string | null };

/**
 * Journals by name, for the feed editor, search page and command palette, in
 * OpenAlex's order: one call to the source autocomplete. The editor asks at
 * every pause in typing, so the last word is usually unfinished, and
 * autocomplete matches it as a prefix where a search does not ("physical rev"
 * finds Physical Review Letters). The relay also bills it as one list call
 * instead of a ten-unit search. No name-score filter as authors get: there it
 * reranks a hundred namesakes.
 */
export async function searchJournals(query: string, options: RequestOptions = {}): Promise<OpenAlexJournal[]> {
  // The same normalisation as the author index, so variants share one cached URL.
  const q = query.replaceAll('|', ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!q) return [];
  const url = new URL('https://api.openalex.org/autocomplete/sources');
  url.searchParams.set('q', q);
  // A journal with no works would make an empty feed.
  url.searchParams.set('filter', 'type:journal,works_count:>0');
  try {
    const data = await openAlexJson<OpenAlexPage<JournalAutocompleteRow>>(url.toString(), {
      timeoutMs: 5000, retries: 0, cacheTtlMs: 10 * 60 * 1000, signal: options.signal, priority: true,
    });
    // Autocomplete answers up to ten rows and takes no `per-page`.
    return (data.results || []).flatMap(({ id, display_name, hint }) => (
      // OpenAlex types the listed working-paper series as journals; the
      // Explorer's Follow leaves them out by the same rule.
      id && display_name && !isListedWorkingPaperSeries(id) ? [{ id, display_name, publisher: hint || null }] : []
    )).slice(0, options.limit ?? 5);
  } catch (error) {
    if (options.throwOnError) throw error;
    return [];
  }
}

// ROR answers a search with one page of twenty. Asking for all of them and
// cutting to five only after the tie-break is the entire fix: cutting first is
// what threw away Massachusetts Institute of Technology, which ROR puts seventh.
const INSTITUTION_SEARCH_CANDIDATES = 20;
const INSTITUTION_SEARCH_LIMIT = 5;

// The same 1 500 ms this search path already allows `enrichAuthorInstitutionLocalization`,
// for the same reason. The search page gives the institutions section 4 500 ms and
// ROR spends ~250 ms of it (measured against the live API, 2026-08-26), so a
// second-and-a-half is affordable while still leaving the section time to
// render. `retries: 0` is load-bearing: the client retries twice by default,
// which would put three timeouts inside a budget that only has room for one.
const INSTITUTION_PROMINENCE_TIMEOUT_MS = 1500;

/**
 * `ror:a|b|c` — values of ONE filter, never `ror:a|ror:b`.
 *
 * The same trap `buildOpenAlexIdFilter` documents for work identifiers:
 * OpenAlex refuses an OR across filters with «It looks like you're trying to do
 * an OR query between filters and it's not supported».
 */
export function buildRorIdFilter(rorIds: unknown) {
  const values = [...new Set((Array.isArray(rorIds) ? rorIds : [])
    .map(id => normalizeRorId(id))
    .filter(Boolean))];
  return values.length > 0 ? `ror:${encodeURIComponent(values.join('|'))}` : '';
}

/**
 * The counts ROR does not carry, for a whole candidate list in one request.
 *
 * Filtering by the ROR identifiers we already hold, rather than searching
 * OpenAlex for the same words a second time, is what makes the coverage
 * complete: measured against the live APIs on 2026-08-26, this answered for
 * 20 of 20 candidates, where `?search=MIT` covered 14 and spent 11 of its 25
 * slots on organisations that were never candidates. A candidate OpenAlex's own
 * relevance leaves out would weigh nothing and sink for a reason that has
 * nothing to do with how prominent it is.
 */
export async function fetchInstitutionProminence(rorIds: unknown, options: InstitutionOptions = {}) {
  const filter = buildRorIdFilter(rorIds);
  if (!filter) return new Map<string, InstitutionProminence>();

  // Injectable for the test, the way `OpenAlexClient` already takes `fetchImpl`
  // and `storage`. The shared client binds `globalThis.fetch` when the module
  // loads — deliberately, so Safari keeps the native receiver — so swapping the
  // global does NOT reach it, and a test that tried would quietly hit the live
  // API and pass on whatever OpenAlex happened to say that day.
  const requestJson: NonNullable<InstitutionOptions['openAlexJson']> = options.openAlexJson || openAlexJson;
  const url = `https://api.openalex.org/institutions?filter=${filter}`
    + `&per-page=${INSTITUTION_SEARCH_CANDIDATES}`
    + '&select=ror,works_count,cited_by_count,summary_stats';
  const data = await requestJson(url, {
    timeoutMs: INSTITUTION_PROMINENCE_TIMEOUT_MS,
    retries: 0,
    cacheTtlMs: 10 * 60 * 1000,
    signal: options.signal,
  });

  const prominenceByRorId = new Map<string, InstitutionProminence>();
  (data?.results || []).forEach((result) => {
    const rorId = normalizeRorId(result?.ror);
    if (rorId) prominenceByRorId.set(rorId, result);
  });
  return prominenceByRorId;
}

/**
 * Fills in the three fields `normalizeRorInstitution` ships as null, and only
 * those.
 *
 * Deliberately NOT `mergeInstitutionWithRor`, which takes `id` from the
 * OpenAlex side. Both search surfaces navigate with
 * `institution.id.split('/').pop()` and expect a ROR identifier there
 * (search-page.tsx, search-command.tsx), so swapping in an OpenAlex id would
 * hand the explorer an `I…` where it wants an `0…` on every institution result.
 */
export function applyInstitutionProminence(institutions: OpenAlexInstitution[], prominenceByRorId: Map<string, InstitutionProminence> | null) {
  if (!prominenceByRorId?.size) return institutions;
  return institutions.map((institution) => {
    const prominence = prominenceByRorId.get(institution._rorId!);
    if (!prominence) return institution;
    return {
      ...institution,
      works_count: prominence.works_count ?? institution.works_count,
      cited_by_count: prominence.cited_by_count ?? institution.cited_by_count,
      summary_stats: prominence.summary_stats ?? institution.summary_stats,
    };
  });
}

/**
 * Best-effort by construction: the prominence lookup can only change the ORDER.
 *
 * OpenAlex is metered and rate-limited and this runs on a 4 500 ms budget, so
 * every way the second request can fail — down, throttled, slow, cancelled —
 * has to leave the candidates exactly as ROR sent them. Losing the tie-break is
 * a worse answer; losing the section is a bug.
 */
async function rankInstitutionsByProminence(query: string, candidates: OpenAlexInstitution[], options: InstitutionOptions = {}) {
  if (candidates.length <= 1) return candidates;

  const prominenceByRorId = await fetchInstitutionProminence(
    candidates.map(candidate => candidate._rorId),
    options,
  ).catch(() => null);
  if (!prominenceByRorId?.size) return candidates;

  return filterRelevantSearchResults(
    query,
    applyInstitutionProminence(candidates, prominenceByRorId),
    institutionSearchValues,
    { getWeight: institutionProminenceWeight },
  );
}

/**
 * Search institutions by name.
 * @param {string} query
 * @returns {Promise<Array>}
 */
export async function searchInstitutions(query: string, options: InstitutionOptions = {}) {
  if (!query) return [];
  try {
    const candidates = await searchRorInstitutions(query, INSTITUTION_SEARCH_CANDIDATES, options);
    const ranked = await rankInstitutionsByProminence(query, candidates, options);
    return ranked.slice(0, INSTITUTION_SEARCH_LIMIT).map(institution => ({
      ...institution,
      country_code: institution.geo?.country || institution.country_code || '',
    }));
  } catch (error) {
    if (options.throwOnError) throw error;
    // Search institutions failed
  }
  return [];
}

function scoreTopicMatch(query: string, values: Array<string | undefined>) {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return -1;

  const queryTokens = normalizedQuery.split(' ').filter(Boolean);
  let bestScore = -1;
  values.forEach((value: string|undefined, index: number) => {
    const normalizedValue = normalizeSearchText(value);
    if (!normalizedValue) return;
    const sourceWeight = Math.max(0, 4 - index);
    const approximate = scoreSearchMatch(normalizedQuery, [normalizedValue]);
    if (approximate >= 82) bestScore = Math.max(bestScore, approximate + sourceWeight);
    if (normalizedValue === normalizedQuery) {
      bestScore = Math.max(bestScore, 100 + sourceWeight);
    } else if (normalizedValue.startsWith(normalizedQuery)) {
      bestScore = Math.max(bestScore, 85 + sourceWeight);
    } else if (normalizedValue.includes(normalizedQuery)) {
      bestScore = Math.max(bestScore, 75 + sourceWeight);
    } else if (queryTokens.length > 1 && queryTokens.every(token => normalizedValue.includes(token))) {
      bestScore = Math.max(bestScore, 65 + sourceWeight);
    }
  });
  return bestScore;
}

export function searchLocalTopics(query: string, limit = 8) {
  if (!query?.trim()) return [];
  const matches: Array<OpenAlexTopic & { _searchScore?: number }> = [];

  Object.entries(CATEGORIES).forEach(([id, category]) => {
    const categoryScore = scoreTopicMatch(query, [
      category.label,
      id,
      category.description,
    ]);
    if (categoryScore >= 0) {
      matches.push({
        id,
        display_name: category.label,
        label: category.label,
        description: category.description,
        level: 0,
        categoryIds: Object.keys(category.subcategories || {}),
        subcategoryCount: Object.keys(category.subcategories || {}).length,
        works_count: null,
        _localTopic: true,
        _searchScore: categoryScore,
      });
    }

    Object.entries(category.subcategories || {}).forEach(([subcategoryId, subcategory]) => {
      const subcategoryScore = scoreTopicMatch(query, [
        subcategory.label,
        subcategoryId,
        category.label,
      ]);
      if (subcategoryScore < 0) return;
      matches.push({
        id: subcategoryId,
        display_name: subcategory.label,
        label: subcategory.label,
        parent_display_name: category.label,
        level: 1,
        categoryIds: [subcategoryId],
        works_count: null,
        _localTopic: true,
        _searchScore: subcategoryScore,
      });
    });
  });

  return matches
    .sort((a, b) => b._searchScore! - a._searchScore! || a.display_name.localeCompare(b.display_name))
    .slice(0, Math.max(1, limit))
    .map(topic => {
      const result = { ...topic };
      delete result._searchScore;
      return result;
    });
}

/**
 * Search PaperTok's bilingual taxonomy first, then enrich it with current
 * OpenAlex topics when the provider is available.
 */
export async function searchConcepts(query: string, options: RequestOptions = {}) {
  if (!query?.trim()) return [];
  const limit = Math.max(1, Math.min(12, Number(options.limit) || 8));
  const normalizedQuery = query.trim();
  const localTopics = searchLocalTopics(normalizedQuery, limit);

  try {
    // Keep the existing free autocomplete endpoint. The existing taxonomy can
    // correct a known topic before the one request, without a second search.
    const url = new URL('https://api.openalex.org/autocomplete/topics');
    url.searchParams.set('q', localTopics[0]?.display_name || normalizedQuery);
    const data = await openAlexJson<OpenAlexPage<OpenAlexTopic> & { topics?: OpenAlexTopic[] }>(url.toString(), {
      timeoutMs: 3500,
      retries: 0,
      cacheTtlMs: 30 * 60 * 1000,
      persistentKey: `topic-autocomplete:${url.searchParams.get('q')!.toLowerCase()}`,
      persistentTtlMs: 7 * 24 * 60 * 60 * 1000,
      staleIfError: true,
      signal: options.signal,
    });

    const seen = new Set(localTopics.flatMap(topic => [
      normalizeSearchText(topic.display_name),
      normalizeSearchText(topic.label),
    ]).filter(Boolean));
    const remoteTopics = (data?.topics || data?.results || []).flatMap(topic => {
      const id = String(topic?.id || '').split('/').pop()!;
      const nameKey = normalizeSearchText(topic?.display_name);
      if (!/^T\d+$/i.test(id) || !nameKey || seen.has(nameKey)) return [];
      seen.add(nameKey);
      return [{
        id,
        display_name: topic.display_name,
        description: topic.description || topic.hint || '',
        level: 2,
        categoryIds: [],
        works_count: Number.isFinite(topic.works_count) ? topic.works_count : null,
        field_display_name: topic.field?.display_name
          || topic.subfield?.display_name
          || topic.field_display_name
          || '',
        keywords: Array.isArray(topic.keywords) ? topic.keywords.slice(0, 5) : [],
        _localTopic: false,
      }];
    });

    return [...localTopics, ...filterRelevantSearchResults(normalizedQuery, remoteTopics, topic => [topic.display_name])].slice(0, limit);
  } catch (error) {
    if (options.throwOnError && localTopics.length === 0) throw error;
    return localTopics;
  }
}

export function getLocalTopicEntity(id: string) {
  const area = CATEGORIES[id];
  if (area) {
    return {
      id,
      display_name: area.label,
      label: area.label,
      description: area.description,
      level: 0,
      categoryIds: Object.keys(area.subcategories || {}),
      _localTopic: true,
    };
  }
  for (const areaValue of Object.values(CATEGORIES)) {
    const subcategory = (areaValue.subcategories as Record<string, { label: string }>)?.[id];
    if (subcategory) {
      return {
        id,
        display_name: subcategory.label,
        label: subcategory.label,
        level: 1,
        categoryIds: [id],
        _localTopic: true,
      };
    }
  }
  return null;
}

/**
 * Look up an OpenAlex institution by its ROR identifier or name.
 * Returns { id, display_name } or null if not found.
 */
export async function findInstitution({ rorUrl, name, aliases = [] }: { rorUrl?: string | null; name?: string; aliases?: string[] }) {
  let resolvedRorUrl = rorUrl;
  if (!resolvedRorUrl && name) {
    const rorInstitution = await resolveRorInstitution({ name }).catch(() => null);
    resolvedRorUrl = rorInstitution?.ror || null;
  }

  if (resolvedRorUrl) {
    const rorId = resolvedRorUrl.replace(/^https?:\/\/ror\.org\//, '');
    const url = `https://api.openalex.org/institutions?filter=ror:${rorId}&select=id,display_name`;
    try {
      const res = await fetchWithTimeout(url, 4000);
      if (res.ok) {
        const data = await res.json() as OpenAlexPage<OpenAlexInstitution>;
        const inst = data.results?.[0];
        if (inst) {
          return {
            id: inst.id.split('/').pop()!,
            display_name: inst.display_name
          };
        }
      }
    } catch { /* ROR lookup failed, try name search */ }
  }

  const candidateNames = [...new Set([name, ...aliases].map(value => value?.trim()).filter(Boolean))];
  for (const candidateName of candidateNames) {
    const url = `https://api.openalex.org/institutions?search=${encodeURIComponent(candidateName!)}&select=id,display_name&per-page=1`;
    try {
      const res = await fetchWithTimeout(url, 4000);
      if (res.ok) {
        const data = await res.json() as OpenAlexPage<OpenAlexInstitution>;
        const inst = data.results?.[0];
        if (inst) {
          return {
            id: inst.id.split('/').pop()!,
            display_name: inst.display_name
          };
        }
      }
    } catch { /* Name lookup failed, try the next alias */ }
  }

  return null;
}

/**
 * The entity the persistent cache already holds for this route, or null —
 * synchronously, for a page deciding what it is born with.
 *
 * `getEntityById` reads the same entry first, but it is async, and a page
 * that awaits it has painted a skeleton by the time it answers. Measured
 * 2026-09-09 on a warm institution: the skeleton stood for 30 ms — two frames
 * — before the hero replaced it, a flash that reads as a glitch rather than
 * as a wait. A page born from this peek paints its data on its first frame,
 * the way one handed over from the search palette does; the load effect still
 * runs and upgrades the record (an institution gains its ROR localisation
 * there), so nothing is lost by not waiting.
 *
 * Authors and institutions only: topics are born from CATEGORIES already, and
 * a project's record is OpenAIRE's, not this cache's. The desktop app also asks
 * for its journals and OpenAlex topics, whose header would otherwise wait for the
 * page to slide in, and then arrive, on every visit. Only a FRESH entry
 * qualifies — a stale one is `getEntityById`'s business, which revalidates.
 */
export function peekEntity(type: 'author', id: string | undefined): OpenAlexAuthor | null;
export function peekEntity(type: string | undefined, id: string | undefined): Entity | null;
export function peekEntity(type: string | undefined, id: string | undefined) {
  if (!id || (type !== 'author' && type !== 'institution' && !(isDesktop() && (type === 'source' || type === 'topic')))) return null;
  const cleanId = String(id).includes('/') ? String(id).split('/').pop()! : String(id);
  const cached = readOpenAlexPersistent<Entity>(`entity:${type}:${cleanId}`, ENTITY_CACHE_TTL_MS);
  if (!cached || cached.stale || !cached.data) return null;
  // The saved OpenAlex snapshot may predate the current registry mapping.
  // Match getEntityById, but leave the first lookup to a visible consumer.
  if (type === 'institution' && isDesktop()) {
    const institution = cached.data as OpenAlexInstitution;
    if (institution.ror) {
      const current = peekRorInstitution(institution.ror);
      return current === undefined ? null : mergeInstitutionWithRor(institution, current);
    }
  }
  return cached.data;
}

/**
 * Fetch entity metadata by ID
 */
export async function getEntityById(type: string | undefined, id: string | undefined, { priority = false }: { priority?: boolean } = {}): Promise<Entity | null> {
  if (!id) return null;
  if (type === 'concept' || type === 'topic') {
    const localTopic = getLocalTopicEntity(id);
    if (localTopic) return localTopic;
  }
  const cleanId = id.includes('/') ? id.split('/').pop()! : id;
  const persistentCacheKey = `entity:${type}:${cleanId}`;
  const cachedEntity = readOpenAlexPersistent<Entity>(persistentCacheKey, ENTITY_CACHE_TTL_MS);
  if (cachedEntity && !cachedEntity.stale) {
    return type === 'institution'
      ? enrichInstitutionWithRor(cachedEntity.data)
      : cachedEntity.data;
  }

  const persistEntity = (data: Entity | null) => {
    if (data) writeOpenAlexPersistent(persistentCacheKey, data);
    return data;
  };
  const readStaleEntity = () => {
    const stale = readOpenAlexPersistent<Entity>(persistentCacheKey, ENTITY_STALE_TTL_MS);
    return stale && !stale.stale
      ? { ...stale.data, _openAlexCacheStatus: 'stale', _openAlexCachedAt: stale.savedAt }
      : null;
  };
  
  // If it's an institution and the ID is a ROR ID, resolve via ROR filter
  if (type === 'institution' && (id.includes('ror.org') || !cleanId.startsWith('I'))) {
    const rorUrl = id.startsWith('http') ? id : `https://ror.org/${cleanId}`;
    const url = `https://api.openalex.org/institutions?filter=ror:${encodeURIComponent(rorUrl)}`;
    const rorPromise = getRorInstitution(rorUrl).catch(() => null);
    try {
      const response = await fetchWithTimeout(url, 10000, undefined, { priority });
      if (response.status === 404) return persistEntity(await rorPromise);
      if (!response.ok) throw new Error(`OpenAlex API error: ${response.status}`);
      const data = await response.json() as OpenAlexPage<OpenAlexInstitution>;
      if (data.results && data.results.length > 0) {
        const institution = data.results[0];
        if (institution.works_count! > 0) {
          return persistEntity(await enrichInstitutionWithRor(institution, await rorPromise));
        }

        const worksUrl = `https://api.openalex.org/works?filter=institutions.ror:${encodeURIComponent(rorUrl)}&per-page=1&select=id`;
        try {
          const worksResponse = await fetchWithTimeout(worksUrl, 10000);
          if (!worksResponse.ok) return persistEntity(await enrichInstitutionWithRor(institution, await rorPromise));
          const worksData = await worksResponse.json() as OpenAlexPage<OpenAlexWork>;
          const withWorks = applyInstitutionWorksFallback(institution, worksData.meta?.count);
          return persistEntity(await enrichInstitutionWithRor(withWorks, await rorPromise));
        } catch {
          return persistEntity(await enrichInstitutionWithRor(institution, await rorPromise));
        }
      }
      return persistEntity(await rorPromise);
    } catch (err) {
      const staleEntity = readStaleEntity();
      if (staleEntity) return enrichInstitutionWithRor(staleEntity, await rorPromise);
      const rorFallback = await rorPromise;
      if (rorFallback) return persistEntity(rorFallback);
      console.error(`OpenAlex getEntityById by ROR filter failed for ${id}`, err);
      throw err;
    }
  }
  
  const endpoint = type === 'institution'
    ? 'institutions'
    : type === 'concept'
      ? 'concepts'
      : type === 'topic'
        ? 'topics'
        : type === 'source'
          ? 'sources'
          : 'authors';
  const url = `https://api.openalex.org/${endpoint}/${cleanId}`;
  
  try {
    const response = await fetchWithTimeout(url, 10000, undefined, { priority });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`OpenAlex API error: ${response.status}`);
    let data = await response.json() as Entity;

    if (type === 'institution' && data?.works_count === 0) {
      const filterKey = (data as OpenAlexInstitution).ror ? 'institutions.ror' : 'institutions.id';
      const filterValue = (data as OpenAlexInstitution).ror || cleanId;
      const worksUrl = `https://api.openalex.org/works?filter=${filterKey}:${encodeURIComponent(filterValue)}&per-page=1&select=id`;
      try {
        const worksResponse = await fetchWithTimeout(worksUrl, 10000);
        if (worksResponse.ok) {
          const worksData = await worksResponse.json() as OpenAlexPage<OpenAlexWork>;
          data = applyInstitutionWorksFallback(data, worksData.meta?.count);
        }
      } catch {
        // Preserve the institution profile even when the metrics fallback is unavailable.
      }
    }

    if (type === 'institution') {
      data = (await enrichInstitutionWithRor(data))!;
    }
    
    // If it's a concept, translate back to Spanish
    if ((type === 'concept' || type === 'topic') && data && data.display_name) {
      let translatedName = data.display_name;
      Object.values(CATEGORIES).forEach(cat => {
        if (cat.label.toLowerCase() === data.display_name.toLowerCase()) translatedName = cat.label;
        if (cat.subcategories) {
          Object.values(cat.subcategories).forEach(sub => {
            if (sub.label.toLowerCase() === data.display_name.toLowerCase()) translatedName = sub.label;
          });
        }
      });
      data.display_name = translatedName;
    }
    
    return persistEntity(data);
  } catch (err) {
    const staleEntity = readStaleEntity();
    if (staleEntity) {
      return type === 'institution'
        ? enrichInstitutionWithRor(staleEntity)
        : staleEntity;
    }
    console.error(`OpenAlex getEntityById failed for ${type} ${id}`, err);
    throw err;
  }
}

export function normalizeRecentImpactEntityId(type: string, value: string | Partial<Entity> | null | undefined) {
  const prefix = type === 'institution' ? 'I' : type === 'author' ? 'A' : '';
  if (!prefix) return '';
  const rawId = typeof value === 'object' ? value?.id : value;
  const match = String(rawId || '').match(new RegExp(`(?:openalex\\.org/)?(${prefix}\\d+)`, 'i'));
  return match?.[1]?.toUpperCase() || '';
}

async function resolveRecentImpactEntityId(type: string, entityOrId: string | (Partial<OpenAlexInstitution> & { orcid?: string | null })) {
  const directId = normalizeRecentImpactEntityId(type, entityOrId);
  if (directId) return directId;

  if (type === 'institution') {
    const rawRor = typeof entityOrId === 'object'
      ? entityOrId?.ror || entityOrId?._rorId || entityOrId?.id
      : entityOrId;
    const rorId = normalizeRorId(rawRor);
    if (!rorId) return '';
    const data = await openAlexJson<OpenAlexPage<Entity>>(
      `https://api.openalex.org/institutions?filter=ror:${rorId}&per-page=1&select=id`,
      {
        timeoutMs: 7000,
        retries: 1,
        cacheTtlMs: 24 * 60 * 60 * 1000,
        persistentKey: `recent-impact-identity:institution:${rorId}`,
        persistentTtlMs: 30 * 24 * 60 * 60 * 1000,
        staleIfError: true,
      },
    );
    return normalizeRecentImpactEntityId(type, data?.results?.[0]?.id);
  }

  const rawOrcid = typeof entityOrId === 'object' ? entityOrId?.orcid : entityOrId;
  const orcid = String(rawOrcid || '').match(/\b\d{4}-\d{4}-\d{4}-\d{3}[\dX]\b/i)?.[0]?.toUpperCase();
  if (!orcid) return '';
  const data = await openAlexJson<OpenAlexPage<Entity>>(
    `https://api.openalex.org/authors?filter=orcid:${encodeURIComponent(orcid)}&per-page=1&select=id`,
    {
      timeoutMs: 7000,
      retries: 1,
      cacheTtlMs: 24 * 60 * 60 * 1000,
      persistentKey: `recent-impact-identity:author:${orcid}`,
      persistentTtlMs: 30 * 24 * 60 * 60 * 1000,
      staleIfError: true,
    },
  );
  return normalizeRecentImpactEntityId(type, data?.results?.[0]?.id);
}

export function buildRecentImpactUrl(type: string, openAlexId: string, period: Pick<ImpactPeriod, 'from' | 'to'>, attempt = 0) {
  const config = getRecentImpactConfig(type);
  const normalizedId = normalizeRecentImpactEntityId(type, openAlexId);
  if (!config || !normalizedId || !period?.from || !period?.to) return '';
  const filterKey = type === 'institution' ? 'institutions.id' : 'author.id';
  const numericSeed = Number(normalizedId.slice(1)) || 1;
  const params = new URLSearchParams({
    filter: [
      `${filterKey}:${normalizedId}`,
      `from_publication_date:${period.from}`,
      `to_publication_date:${period.to}`,
    ].join(','),
    sample: String(config.sampleSize),
    seed: String(numericSeed + attempt),
    'per-page': String(config.sampleSize),
    select: 'id,fwci,publication_date',
  });
  return `https://api.openalex.org/works?${params}`;
}

export async function fetchRecentImpactWorks(type: string, openAlexId: string, period: Pick<ImpactPeriod, 'from' | 'to'>, fetchJson: (url: string, options: OpenAlexJsonOptions<OpenAlexPage<OpenAlexWork>>) => Promise<OpenAlexPage<OpenAlexWork>> = openAlexJson) {
  const config = getRecentImpactConfig(type);
  if (!config) return { works: [], attempts: 0 };
  const uniqueWorks = new Map<string, OpenAlexWork>();
  let attempts = 0;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const url = buildRecentImpactUrl(type, openAlexId, period, attempt);
    if (!url) break;
    const data = await fetchJson(url, {
      timeoutMs: 12000,
      cacheTtlMs: 60 * 60 * 1000,
      retries: 1,
    });
    attempts += 1;
    const results = Array.isArray(data?.results) ? data.results : [];
    results.forEach((work, index) => {
      const key = work?.id || `${attempt}:${index}`;
      uniqueWorks.set(key, work);
    });

    const works = [...uniqueWorks.values()];
    if (calculateEntityRecentImpact(works, config.minimumSampleSize).available) break;
    if (results.length < config.sampleSize) break;
  }

  return { works: [...uniqueWorks.values()], attempts };
}

function recentImpactCacheTtl(impact: RecentImpact | null | undefined) {
  return impact?.available ? IMPACT_CACHE_TTL_MS : IMPACT_INSUFFICIENT_TTL_MS;
}

export async function getEntityRecentImpact(type: string, entityOrId: string | (Partial<OpenAlexInstitution> & { orcid?: string | null }), now = new Date()): Promise<RecentImpact | null> {
  const config = getRecentImpactConfig(type);
  if (!config || !entityOrId) return null;
  const period = getRecentImpactPeriod(now);
  const openAlexId = await resolveRecentImpactEntityId(type, entityOrId);
  if (!openAlexId) {
    return {
      available: false,
      reason: 'unresolved_identity',
      sampleSize: 0,
      minimumSampleSize: config.minimumSampleSize,
      period,
      source: 'OpenAlex',
    };
  }

  const cacheKey = `${type}:${openAlexId}:${period.from}:${period.to}`;
  const memoryEntry = RECENT_IMPACT_CACHE.get(cacheKey);
  if (memoryEntry && Date.now() - memoryEntry.savedAt <= recentImpactCacheTtl(memoryEntry.data)) {
    return {
      ...memoryEntry.data,
      cacheStatus: 'memory-cache',
      cachedAt: memoryEntry.savedAt,
    };
  }
  if (memoryEntry) RECENT_IMPACT_CACHE.delete(cacheKey);

  const persistentCacheKey = `recent-impact:v2:${cacheKey}`;
  const cachedImpact = readOpenAlexPersistent<RecentImpact>(persistentCacheKey, Number.POSITIVE_INFINITY);
  if (cachedImpact && cachedImpact.ageMs <= recentImpactCacheTtl(cachedImpact.data)) {
    const impact = {
      ...cachedImpact.data,
      cacheStatus: 'fresh-cache',
      cachedAt: cachedImpact.savedAt,
    };
    RECENT_IMPACT_CACHE.set(cacheKey, { data: impact, savedAt: cachedImpact.savedAt });
    return impact;
  }

  try {
    const sample = await fetchRecentImpactWorks(type, openAlexId, period);
    const impact = {
      ...calculateEntityRecentImpact(sample.works, config.minimumSampleSize),
      entityType: type,
      openAlexId,
      period,
      source: 'OpenAlex',
      sampled: true,
      sampleAttempts: sample.attempts,
      cacheStatus: 'network',
      cachedAt: Date.now(),
    };

    if (!impact.available && cachedImpact?.data?.available && cachedImpact.ageMs <= IMPACT_STALE_TTL_MS) {
      return {
        ...cachedImpact.data,
        cacheStatus: 'stale-cache',
        stale: true,
        cachedAt: cachedImpact.savedAt,
      };
    }

    writeOpenAlexPersistent(persistentCacheKey, impact);
    RECENT_IMPACT_CACHE.set(cacheKey, { data: impact, savedAt: impact.cachedAt });
    return impact;
  } catch (error) {
    if (cachedImpact?.data?.available && cachedImpact.ageMs <= IMPACT_STALE_TTL_MS) {
      return {
        ...cachedImpact.data,
        cacheStatus: 'stale-cache',
        stale: true,
        rateLimited: isOpenAlexRateLimitError(error),
        cachedAt: cachedImpact.savedAt,
      };
    }
    throw error;
  }
}

// What the Explorer screen waits before giving up on its primary list.
// The Worker's own OpenAlex deadline is 8 s (`UPSTREAM_TIMEOUT_MS`), so cutting
// an institution off at 3.5 s aborted cold queries (e.g. Royal Observatory at
// ~4.5 s) just before the Worker finished and cached them, while Crossref
// (~6 s) missed the remaining half-budget too. 9 s covers OpenAlex + transfer
// and leaves ~5.75 s inside this budget for Crossref when OpenAlex stalls.
export const ENTITY_SCREEN_BUDGET_MS = 15_000;
const ENTITY_BACKGROUND_BUDGET_MS = 7_000;

/**
 * Fetch works for a specific entity
 * type: 'institution', 'concept', 'topic', 'source', 'author'
 * sortBy: 'cited_by_count:desc' or 'publication_date:desc'
 * filters: { category: string, peerReviewed: boolean, dateRange: string }
 */
export async function getWorksByEntity(type: string|undefined, id: string|undefined, sortBy = 'cited_by_count:desc', page = 1, searchQuery = '', filters: WorksFilters = {}, entityName = '', { priority = false }: { priority?: boolean } = {}) {
  if (!id) return { papers: [], total: 0 };

  const startedAt = Date.now();
  const budgetMs = priority ? ENTITY_SCREEN_BUDGET_MS : ENTITY_BACKGROUND_BUDGET_MS;
  const primaryTimeoutMs = priority
    ? (type === 'institution' ? 9_000 : 10_000)
    : (type === 'institution' ? 3_500 : ENTITY_BACKGROUND_BUDGET_MS);
  
  const cleanId = id.includes('/') ? id.split('/').pop()! : id;
  const isRor = type === 'institution' && (id.includes('ror.org') || !cleanId.startsWith('I'));
  
  let filterKey;
  if (type === 'institution') {
    filterKey = isRor ? 'institutions.ror' : 'institutions.id';
  } else if (type === 'concept') {
    filterKey = 'concepts.id';
  } else if (type === 'topic') {
    filterKey = 'topics.id';
  } else if (type === 'source') {
    filterKey = 'locations.source.id';
  } else {
    filterKey = 'author.id';
  }
  
  const filterId = isRor ? (id.startsWith('http') ? id : `https://ror.org/${cleanId}`) : cleanId;
  let filterParams = `${filterKey}:${filterId}`;
  
  // Advanced Filters. The Explorer still drops what `openAlexPeerReviewed`
  // does not call reviewed. Asking OpenAlex to leave out what it can name
  // keeps a page of working papers from arriving only to be emptied.
  if (filters.peerReviewed) {
    filterParams += `,primary_location.is_published:true,${OPENALEX_PEER_REVIEWED_FILTER}`;
  }
  if (filters.category) {
    const areaKey = areaKeyForCategory(filters.category);
    const areaFilter = areaKey && openAlexLabelFilterForArea(areaKey);
    if (areaFilter) filterParams += `,${areaFilter}`;
  }
  if (filters.dateRange) {
    const today = new Date();
    if (filters.dateRange === 'last_year') {
      const lastYear = new Date(today.setFullYear(today.getFullYear() - 1)).toISOString().split('T')[0];
      filterParams += `,from_publication_date:${lastYear}`;
    } else if (filters.dateRange === 'last_5_years') {
      const last5Years = new Date(today.setFullYear(today.getFullYear() - 5)).toISOString().split('T')[0];
      filterParams += `,from_publication_date:${last5Years}`;
    }
  }
  
  // An author's `counts_by_year` counts works by publication year too, but
  // OpenAlex computes it apart from this query and the two can disagree: on
  // 2026-11-28 one author's 2024 was 150 there and 133 here.
  if (filters.year) filterParams += `,publication_year:${filters.year}`;

  let url = `https://api.openalex.org/works?filter=${filterParams}&sort=${sortBy}&per-page=30&page=${page}&select=${OPENALEX_WORK_SEARCH_FIELDS.join(',')}`;
  if (searchQuery) {
     url += `&search=${encodeURIComponent(searchQuery)}`;
  }
  // The page is persisted as the papers it became, not as the raw response
  // (open-alex-client.ts says why), under the query it was asked with. Keyed by
  // the reader's filters (`v3`), a "Peer-reviewed only" page fetched before
  // the query named the working-paper series would answer the narrower query,
  // whose page numbers count other works. `v2` papers were built before
  // `openAlexPeerReviewed` and carry `peerReviewed: true` for working papers,
  // reports and works with no venue. Both kinds of page age out.
  const worksCacheKey = `entity-works-v4:${url.slice(url.indexOf('?') + 1)}`;
  
  try {
    const data = await openAlexJson<ReturnType<typeof slimWorksPage>, OpenAlexPage<OpenAlexWork>>(url, {
      timeoutMs: primaryTimeoutMs,
      retries: 0,
      cacheTtlMs: 5 * 60 * 1000,
      persistentKey: worksCacheKey,
      persistentTtlMs: ENTITY_WORKS_CACHE_TTL_MS,
      staleIfError: true,
      persistentSlim: slimWorksPage,
      priority,
    });
    if (data && data.papers) {
       return { papers: data.papers, total: data.total || 0 };
    }
  } catch (err) {
    console.error(`OpenAlex getWorksByEntity failed for ${type} ${id}`, err);
    if (type === 'institution') {
      try {
        // Whatever is left of the screen's budget (capped at 8 s on a fast
        // OpenAlex refusal), never less than the 1500 ms below which asking is
        // pointless.
        const remainingMs = Math.max(1500, Math.min(8_000, budgetMs - (Date.now() - startedAt) - 250));
        return await getInstitutionWorksFromCrossref(
          entityName,
          page,
          searchQuery,
          filters,
          crossrefUrl => fetchWithTimeout(crossrefUrl, remainingMs),
        );
      } catch (fallbackError) {
        console.error(`Crossref institution fallback failed for ${entityName || id}`, fallbackError);
      }
    }
    throw err;
  }
  return { papers: [], total: 0 };
}

const AUTHORS_PER_PAGE = 30;
const SOURCE_AUTHOR_GROUPS_LIMIT = 200;

interface OpenAlexGroupEntry {
  key?: string;
  key_display_name?: string;
  count?: number;
}

interface OpenAlexGroupPage {
  group_by?: OpenAlexGroupEntry[];
}

const LATIN_FOLDS: Record<string, string> = {
  ł: 'l', ø: 'o', đ: 'd', ð: 'd', ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th', ı: 'i',
};

function normalizeAuthorSearch(value: string) {
  return value
    .toLowerCase()
    .replace(/[łøđðßæœþı]/g, ch => LATIN_FOLDS[ch] ?? ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2010-\u2015\u2212'\u2018\u2019\u02bc.,-]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function matchesAuthorQuery(name: string, queryTokens: string[]) {
  if (queryTokens.length === 0) return true;
  const haystack = normalizeAuthorSearch(name);
  const compact = haystack.replace(/ /g, '');
  return queryTokens.every(token => haystack.includes(token) || compact.includes(token));
}

function slimSourceAuthorGroups(data: OpenAlexGroupPage | null | undefined) {
  const seen = new Set<string>();
  const groups: Array<{ id: string; name: string }> = [];
  for (const entry of data?.group_by ?? []) {
    const rawId = typeof entry?.key === 'string' ? entry.key.split('/').pop() ?? '' : '';
    if (!/^A\d+$/.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    groups.push({ id: rawId, name: typeof entry?.key_display_name === 'string' ? entry.key_display_name : '' });
  }
  return { groups };
}

/**
 * Fetch authors for a specific entity (institution, topic, concept or source/journal).
 */
export async function getAuthorsByEntity(type: string|undefined, id: string, page = 1, searchQuery = '', entityName = '', { priority = false }: { priority?: boolean } = {}) {
  if (!id || type === 'author') return { authors: [], total: 0 };

  const cleanId = id.includes('/') ? id.split('/').pop()! : id;
  if (!cleanId) return { authors: [], total: 0 };

  // OpenAlex `/authors` has no source filter. Group the journal's works by author
  // (up to OpenAlex's 200-group limit) and hydrate each 30-author page by ID,
  // preserving the journal publication-count order within one shared deadline.
  if (type === 'source') {
    const startedAt = Date.now();
    const totalBudgetMs = priority ? 11_000 : 7_000;
    const groupParams = new URLSearchParams({
      filter: `locations.source.id:${cleanId}`,
      group_by: 'authorships.author.id',
      'per-page': String(SOURCE_AUTHOR_GROUPS_LIMIT),
    });
    const groupUrl = `https://api.openalex.org/works?${groupParams}`;
    try {
      const grouped = await openAlexJson<ReturnType<typeof slimSourceAuthorGroups>, OpenAlexGroupPage>(groupUrl, {
        timeoutMs: priority ? 9_000 : 5_000,
        retries: 0,
        cacheTtlMs: 5 * 60 * 1000,
        persistentKey: `entity-source-authors-v1:${cleanId}`,
        persistentTtlMs: ENTITY_WORKS_CACHE_TTL_MS,
        staleIfError: true,
        persistentSlim: slimSourceAuthorGroups,
        priority,
      });
      const allGroups = grouped?.groups ?? [];
      const normalizedQuery = normalizeAuthorSearch(searchQuery);
      const queryTokens = normalizedQuery ? normalizedQuery.split(' ') : [];
      const matched = queryTokens.length > 0
        ? allGroups.filter(entry => matchesAuthorQuery(entry.name, queryTokens))
        : allGroups;
      const offset = (Math.max(1, page) - 1) * AUTHORS_PER_PAGE;
      const pageIds = matched.slice(offset, offset + AUTHORS_PER_PAGE).map(entry => entry.id);
      if (pageIds.length === 0) return { authors: [], total: matched.length };

      const authorParams = new URLSearchParams({
        filter: `ids.openalex:${pageIds.join('|')}`,
        'per-page': String(pageIds.length),
      });
      const authorsUrl = `https://api.openalex.org/authors?${authorParams}`;
      // Key by the exact IDs so refreshed groups never read an older page's slice.
      const authorsCacheKey = `entity-authors-v3:source:${cleanId}:${pageIds.join('|')}`;
      const remainingMs = Math.max(1_500, totalBudgetMs - (Date.now() - startedAt));
      const data = await openAlexJson<ReturnType<typeof slimAuthorsPage>, OpenAlexPage<OpenAlexAuthor>>(authorsUrl, {
        timeoutMs: remainingMs,
        retries: 0,
        cacheTtlMs: 5 * 60 * 1000,
        persistentKey: authorsCacheKey,
        persistentTtlMs: ENTITY_WORKS_CACHE_TTL_MS,
        staleIfError: true,
        persistentSlim: slimAuthorsPage,
        priority,
      });
      const requested = new Set(pageIds);
      const byId = new Map<string, ReturnType<typeof slimAuthorsPage>['authors'][number]>();
      const extra: ReturnType<typeof slimAuthorsPage>['authors'] = [];
      for (const author of data?.authors ?? []) {
        if (!author?.id) continue;
        const shortId = author.id.split('/').pop() ?? author.id;
        if (requested.has(shortId) && !byId.has(shortId)) byId.set(shortId, author);
        else extra.push(author);
      }
      const seenIds = new Set<string>();
      const authors = [
        ...pageIds.map(authorId => byId.get(authorId)).filter((author): author is NonNullable<typeof author> => Boolean(author)),
        ...extra,
      ].filter(author => {
        if (seenIds.has(author.id)) return false;
        seenIds.add(author.id);
        return true;
      });
      return { authors, total: matched.length };
    } catch (err) {
      console.error(`OpenAlex getAuthorsByEntity failed for ${type} ${id}`, err);
      throw err;
    }
  }

  const isRor = type === 'institution' && (id.includes('ror.org') || !cleanId.startsWith('I'));

  let filterKey;
  if (type === 'institution') {
    filterKey = isRor ? 'last_known_institutions.ror' : 'last_known_institutions.id';
  } else if (type === 'topic') {
    filterKey = 'topics.id';
  } else {
    filterKey = 'x_concepts.id';
  }

  const filterId = isRor ? (id.startsWith('http') ? id : `https://ror.org/${cleanId}`) : cleanId;
  const params = new URLSearchParams({
    filter: `${filterKey}:${filterId}`,
    sort: 'cited_by_count:desc',
    'per-page': String(AUTHORS_PER_PAGE),
    page: String(page),
  });
  if (searchQuery) params.set('search', searchQuery);
  const url = `https://api.openalex.org/authors?${params}`;
  const authorsCacheKey = `entity-authors-v3:${type}:${cleanId}:${page}:${searchQuery.trim().toLowerCase()}`;
  
  try {
    const data = await openAlexJson<ReturnType<typeof slimAuthorsPage>, OpenAlexPage<OpenAlexAuthor>>(url, {
      timeoutMs: priority ? 9_000 : 7_000,
      retries: 0,
      cacheTtlMs: 5 * 60 * 1000,
      persistentKey: authorsCacheKey,
      persistentTtlMs: ENTITY_WORKS_CACHE_TTL_MS,
      staleIfError: true,
      persistentSlim: slimAuthorsPage,
      priority,
    });
    if (data && data.authors) {
       return { authors: data.authors, total: data.total || 0 };
    }
  } catch (err) {
    console.error(`OpenAlex getAuthorsByEntity failed for ${type} ${id}`, err);
    if (type === 'institution') {
      try {
        return await getInstitutionAuthorsFromCrossref(
          entityName,
          page,
          searchQuery,
          crossrefUrl => fetchWithTimeout(crossrefUrl, 10000),
        );
      } catch (fallbackError) {
        console.error(`Crossref institution authors fallback failed for ${entityName || id}`, fallbackError);
      }
    }
    throw err;
  }
  return { authors: [], total: 0 };
}

const DOI_CHUNK_SIZE = 40;
// The Worker's OpenAlex relay drops a parameter longer than 2,000 characters
// (worker/openalex-api.ts), and OpenAlex then lists works without the filter,
// so a chunk also ends before its filter grows past that.
const DOI_FILTER_MAX_LENGTH = 1_900;

/** The DOIs in chunks of at most 40 whose `doi:A|B|C` filter stays under the relay's limit. */
function doiChunks(dois: string[]) {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let length = 'doi:'.length;
  for (const doi of dois) {
    if (chunk.length > 0 && (chunk.length === DOI_CHUNK_SIZE || length + 1 + doi.length > DOI_FILTER_MAX_LENGTH)) {
      chunks.push(chunk);
      chunk = [];
      length = 'doi:'.length;
    }
    length += (chunk.length > 0 ? 1 : 0) + doi.length;
    chunk.push(doi);
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

type WorkLookupOptions = {
  includeTopics?: boolean;
  /** Told the identifiers of each chunk OpenAlex did not answer; the chunks that answered are still returned. */
  onRequestFailed?: (ids: string[], error: unknown) => void;
};

/** Asks for the works of each chunk in turn, keeping every chunk that answers. */
async function fetchWorkChunks(chunks: string[][], filterFor: (chunk: string[]) => string, { onRequestFailed, includeTopics }: WorkLookupOptions) {
  const results: OpenAlexWork[] = [];
  for (const chunk of chunks) {
    const url = `https://api.openalex.org/works?filter=${filterFor(chunk)}&per-page=50`;
    try {
      const response = await fetchWithTimeout(url, 10000);
      if (!response.ok) throw new Error(`OpenAlex answered ${response.status}`);
      const data = await response.json() as OpenAlexPage<OpenAlexWork>;
      if (data && data.results) {
        results.push(...data.results);
      }
    } catch (err) {
      if (onRequestFailed) onRequestFailed(chunk, err);
      else console.error('OpenAlex works lookup failed', err);
    }
  }
  return results.map(work => formatOpenAlexWorkAsPaper(work, includeTopics));
}

/**
 * Fetch full paper metadata from OpenAlex using a list of DOIs,
 * and format them as standard Paper objects (since they might not be on arXiv).
 * A chunk OpenAlex does not answer is left out and reported to `onRequestFailed`.
 */
export async function fetchPapersByDois(dois: string[], options: WorkLookupOptions = {}) {
  if (!dois || dois.length === 0) return [];

  // An OpenAlex filter has no escape for its `|` and `,` separators, so a DOI
  // holding one cannot be asked for, nor one longer than a whole filter.
  const cleanDois = dois.map(doi => {
    if (doi.includes('doi.org/')) return doi.split('doi.org/')[1];
    return doi;
  }).filter(doi => doi && !/[|,]/.test(doi) && doi.length < DOI_FILTER_MAX_LENGTH - 'doi:'.length);

  if (cleanDois.length === 0) return [];

  // OpenAlex OR syntax requires the property name once: filter=doi:A|B|C.
  // Each DOI is encoded, so a `#`, `&` or `+` in one stays part of it.
  return fetchWorkChunks(doiChunks(cleanDois), chunk => `doi:${chunk.map(encodeURIComponent).join('|')}`, options);
}

/** The same for OpenAlex work ids (`W123`), fifty to a request. */
export async function fetchPapersByOpenAlexIds(ids: string[], options: WorkLookupOptions = {}) {
  const workIds = [...new Set(ids.filter(id => /^W\d+$/.test(id)))];
  const chunks: string[][] = [];
  for (let index = 0; index < workIds.length; index += 50) chunks.push(workIds.slice(index, index + 50));
  return fetchWorkChunks(chunks, buildOpenAlexIdFilter, options);
}

const ORCID_WORKS_PAGE_SIZE = 50;
/** How many of the works OpenAlex attributes to an ORCID iD are read, newest first. */
export const ORCID_ATTRIBUTED_WORKS_MAX = 200;

/**
 * The works OpenAlex attributes to an ORCID iD (`author.orcid`), newest
 * first, at most ORCID_ATTRIBUTED_WORKS_MAX of them, a page at a time with no
 * retry. `total` is how many OpenAlex attributes in all. Rejects when the
 * first page does not come; a later page that does not come ends the list
 * there, with `complete: false`. `authorIds` are the OpenAlex author ids
 * (`A123`) that carry the iD on those works, the reader's own. Kept out of
 * the app's response cache, since they describe the reader; the relay's
 * public answer can still come from the browser's HTTP cache for 5 minutes
 * and from the relay's for a day.
 */
export async function getWorksByOrcid(orcidId: string) {
  const papers: Paper[] = [];
  const authorIds = new Set<string>();
  let total = 0;
  for (let page = 1; papers.length < ORCID_ATTRIBUTED_WORKS_MAX; page += 1) {
    const url = `https://api.openalex.org/works?filter=author.orcid:${encodeURIComponent(orcidId)}&sort=publication_date:desc&per-page=${ORCID_WORKS_PAGE_SIZE}&page=${page}`;
    let data: OpenAlexPage<OpenAlexWork>;
    try {
      data = await openAlexJson<OpenAlexPage<OpenAlexWork>>(url, { timeoutMs: 10_000, retries: 0, cacheTtlMs: 0 });
    } catch (error) {
      if (page === 1) throw error;
      console.warn('OpenAlex stopped answering for the works of an ORCID iD', error);
      return { papers, total, complete: false, authorIds: [...authorIds] };
    }
    const results = Array.isArray(data?.results) ? data.results : [];
    if (page === 1) total = Number(data?.meta?.count) || 0;
    papers.push(...results.map(work => formatOpenAlexWorkAsPaper(work, true)));
    for (const id of results.flatMap(work => authorIdsWithOrcid(work, orcidId))) authorIds.add(id);
    if (results.length < ORCID_WORKS_PAGE_SIZE) break;
  }
  return { papers: papers.slice(0, ORCID_ATTRIBUTED_WORKS_MAX), total: Math.max(total, papers.length), complete: true, authorIds: [...authorIds] };
}

/** An OpenAlex author id in its short form (`A123`), from the id or its address. */
export function openAlexAuthorId(value: unknown) {
  return String(value ?? '').trim().match(/^(?:https?:\/\/openalex\.org\/)?(A\d+)$/i)?.[1].toUpperCase() ?? null;
}

/** An ORCID iD as OpenAlex writes it (`https://orcid.org/<iD>`), in its bare form. */
function bareOrcid(value: unknown) {
  return String(value ?? '').trim().match(/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i)?.[1].toUpperCase() ?? null;
}

/** The ORCID iDs of an authorship's author, bare: the one OpenAlex set and the ones it observed for them. */
function authorOrcids(author: NonNullable<OpenAlexWork['authorships']>[number]['author']) {
  const observed = Array.isArray(author?.observed_orcids) ? author.observed_orcids : [];
  return [author?.orcid, ...observed].map(bareOrcid).filter((id): id is string => id !== null);
}

/** The ORCID iDs of a work's authorships, bare. */
function authorshipOrcids(work: OpenAlexWork) {
  return (work.authorships ?? []).flatMap(authorship => authorOrcids(authorship.author));
}

/** The author ids of a work's authorships that carry the ORCID iD `orcidId`. */
function authorIdsWithOrcid(work: OpenAlexWork, orcidId: string) {
  return (work.authorships ?? []).flatMap((authorship) => {
    const id = openAlexAuthorId(authorship.author?.id);
    return id && authorOrcids(authorship.author).includes(orcidId.toUpperCase()) ? [id] : [];
  });
}

/** How many of the newest papers citing the reader's works My profile asks for. */
export const CITING_WORKS_PAGE_SIZE = 20;
/** How many of the reader's works one request names; the relay drops a filter value over 2,000 characters. */
export const CITING_WORKS_MAX_CITED = 50;

/** `date` as the calendar day twelve months earlier, local time, written `YYYY-MM-DD`. */
export function twelveMonthsBefore(date: Date) {
  const day = new Date(date.getFullYear() - 1, date.getMonth(), date.getDate());
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/**
 * The OpenAlex request for the newest papers published since `since` that
 * cite any of `workIds` (`W123`, at most CITING_WORKS_MAX_CITED), with the
 * fields a paper is made from and the reference list each citing work is
 * matched against.
 */
export function citingWorksUrl(workIds: string[], since: string) {
  const ids = [...new Set(workIds.filter(id => /^W\d+$/.test(id)))].slice(0, CITING_WORKS_MAX_CITED);
  const select = [...OPENALEX_WORK_SEARCH_FIELDS, 'referenced_works'].join(',');
  return `https://api.openalex.org/works?filter=cites:${encodeURIComponent(ids.join('|'))},from_publication_date:${since}`
    + `&sort=publication_date:desc&per-page=${CITING_WORKS_PAGE_SIZE}&select=${select}`;
}

/** A paper citing the reader's works, with the works it references (`W123`) and its authors' ORCID iDs. */
export interface CitingWork { paper: Paper; references: string[]; orcids: string[] }

/**
 * The newest CITING_WORKS_PAGE_SIZE papers published since `since` that cite
 * any of `workIds`, as one request through the relay with no retry, kept out
 * of the app's response cache like the works of the iD. `total` is how many
 * OpenAlex lists in all. Rejects when OpenAlex does not answer.
 */
export async function getWorksCiting(workIds: string[], since: string) {
  const data = await openAlexJson<OpenAlexPage<OpenAlexWork>>(citingWorksUrl(workIds, since), { timeoutMs: 10_000, retries: 0, cacheTtlMs: 0 });
  const results = Array.isArray(data?.results) ? data.results.filter(work => work?.id) : [];
  return {
    works: results.map((work): CitingWork => ({
      paper: formatOpenAlexWorkAsPaper(work),
      references: (work.referenced_works ?? []).map(id => String(id).split('/').pop()!.toUpperCase()).filter(id => /^W\d+$/.test(id)),
      orcids: authorshipOrcids(work),
    })),
    total: Math.max(Number(data?.meta?.count) || 0, results.length),
  };
}

/**
 * A works page as the Explorer keeps it: the papers, not the works. A raw
 * page of thirty works ran to over a million characters (inverted-index
 * abstracts, authorships, locations); the papers made from it are a tenth of
 * that, and are all the page ever reads.
 */
export function slimWorksPage(data: OpenAlexPage<OpenAlexWork> | null) {
  const papers = Array.isArray(data?.results) ? data.results.map(work => formatOpenAlexWorkAsPaper(work)).filter(Boolean) : [];
  return { papers, total: data?.meta?.count || 0 };
}

/** An authors page as the Explorer keeps it: the seven fields its cards show. */
export function slimAuthorsPage(data: OpenAlexPage<OpenAlexAuthor>) {
  const authors = Array.isArray(data?.results) ? data.results.map(author => ({
    id: author.id,
    display_name: author.display_name,
    works_count: author.works_count || 0,
    cited_by_count: author.cited_by_count || 0,
    h_index: author.summary_stats ? author.summary_stats.h_index : 0,
    institution: (author.last_known_institutions && author.last_known_institutions.length > 0)
      ? author.last_known_institutions[0].display_name
      : null,
    concepts: author.x_concepts ? author.x_concepts.slice(0, 3) : [],
  })) : [];
  return { authors, total: data?.meta?.count || 0 };
}

/**
 * One work fetched from OpenAlex by its arXiv id, as a full paper and as the
 * enrichment `enrichPapersBatch` reads from a work. The public paper page asks
 * for it beside arXiv: it is the page's fallback when arXiv is slow or refuses
 * to answer (arXiv rate-limits by IP in bursts, while OpenAlex indexes the same
 * preprints), and the enrichment merged onto arXiv's record when arXiv answers.
 */
export async function fetchPaperByArxivIdViaOpenAlex(arxivId: unknown, { timeoutMs = 8000 } = {}) {
  const clean = String(arxivId || '').replace(/^arxiv:/i, '').replace(/v\d+$/i, '').trim();
  if (!clean) return null;
  // Same landing-page filter the enrichment batch uses: OpenAlex has no
  // first-class arXiv id field.
  const filter = `locations.landing_page_url:${encodeURIComponent(
    `http://arxiv.org/abs/${clean}|https://arxiv.org/abs/${clean}`,
  )}`;
  try {
    const response = await fetchWithTimeout(`https://api.openalex.org/works?filter=${filter}&per_page=1`, timeoutMs);
    if (!response?.ok) return null;
    const data = await response.json() as OpenAlexPage<OpenAlexWork>;
    const work = data?.results?.[0];
    if (!work) return null;
    const mapped = mapOpenAlexEnrichmentWork(work);
    // Cached like `enrichPapersBatch`'s answers, so the feed and the next
    // visit do not ask for it again; only a work OpenAlex files under this
    // arXiv id, so the feed's own choice among several is not replaced.
    if (mapped?.arxivId === clean) rememberEnrichment(work, mapped);
    return { paper: formatOpenAlexWorkAsPaper(work), enrichment: mapped?.enrichment ?? null };
  } catch (error) {
    console.warn('OpenAlex arXiv fallback failed', error);
    return null;
  }
}

/**
 * One work fetched from OpenAlex by a provider id the feed keys papers with:
 * an OpenAlex work id (`W2741809807`) or a PubMed id (`pmid:31234567`), both
 * of which `GET /works/{id}` resolves directly, or a DOI (`works/doi:…`).
 * This is how the public paper page opens the likes and saves the feed
 * remembered under those ids — a paper liked from an OpenAlex or PubMed card
 * had no DOI or arXiv id stored beside it, so its row on the profile could not
 * link anywhere — and how it opens a paper by DOI: one work by id is free on
 * OpenAlex and never refused by the Worker's budget, where the `filter=doi:`
 * list it used is billed (PAP-88). A DOI with no path id (`doiPathId`) is
 * still asked for as that list, one work long, which the Worker bills one
 * unit as a paper being opened.
 *
 * The returned paper carries the id the feed would have given it
 * (`openalex:W…` / `pmid:…`), so a like made on the page lands on the same
 * interaction document as one made on the card. A paper opened by DOI keeps
 * the id the DOI list gave it.
 *
 * `openAlexJson` is injectable for the test: the shared client binds
 * `globalThis.fetch` when the module loads, so swapping the global would not
 * reach it.
 */
export async function fetchPaperByWorkId(type: unknown, value: unknown, options: { timeoutMs?: number; openAlexJson?: (url: string, options: OpenAlexJsonOptions<OpenAlexWorkOrPage>) => Promise<OpenAlexWorkOrPage> } = {}) {
  const kind = String(type || '').toLowerCase();
  const clean = String(value || '').trim();
  const doi = kind === 'doi' ? normalizePublicDoi(clean) : '';
  const lookup = kind === 'openalex' && /^W\d+$/i.test(clean)
    ? clean.toUpperCase()
    : kind === 'pmid' && /^\d+$/.test(clean) ? `pmid:${clean}` : '';
  if (!lookup && !doi) return null;
  const feedId = kind === 'openalex' ? `openalex:${lookup}` : lookup;

  const doiPath = doi ? doiPathId(doi) : '';
  const url = doi && !doiPath
    ? `https://api.openalex.org/works?filter=doi:${encodeURIComponent(doi)}&per-page=1`
    : `https://api.openalex.org/works/${doiPath || encodeURIComponent(lookup)}`;

  const requestJson: (url: string, options: OpenAlexJsonOptions<OpenAlexWorkOrPage>) => Promise<OpenAlexWorkOrPage> = options.openAlexJson || openAlexJson;
  try {
    const answer = await requestJson(url, {
      timeoutMs: options.timeoutMs ?? 8000,
      retries: 0,
      cacheTtlMs: 5 * 60 * 1000,
    });
    const work = answer && 'results' in answer ? answer.results?.[0] : answer as OpenAlexWork | null;
    if (!work?.id) return null;
    const paper = formatOpenAlexWorkAsPaper(work);
    return doi ? paper : { ...paper, id: feedId };
  } catch (error) {
    // A 404 is an id nobody can open, which the page reports as not found;
    // anything else is the provider misbehaving, and the page offers a retry.
    if ((error as { status?: number } | null)?.status === 404) return null;
    throw error;
  }
}
