import type { CitationRow } from '../src/utils/citation-graph.ts';
import type { WorkerEnv } from './env.ts';
import type { Paper } from '../src/models/paper.ts';
import type { OpenAlexWork } from './openalex-api.ts';
import type { VerifiedIdentity } from './firebase-auth.ts';
import type { UpstreamError } from './provider-runtime.ts';

type CitationConnection = { doi?: string; openAlexId?: string; relation?: string };


import {
  deduplicateCitationGraphPapers,
  extractCitationDoi,
  extractCitationOpenAlexId,
  normalizeCitationDoi,
  normalizeCitationRows,
} from '../src/utils/citation-graph.ts';
import { usableOpenAlexAbstract } from '../src/utils/open-alex-abstract.ts';
import { openAlexIsWorkingPaper, openAlexPeerReviewed, openAlexPublicationStatus } from '../src/utils/publication-status.ts';
import { readBoundedJson } from './bounded-body.ts';
import { allowedOrigins, corsHeaders, json } from './http.ts';
import { addOpenAlexCredentials, fetchOpenAlexJsonWithFallback, openAlexCitingWorksUrl } from './openalex-api.ts';
import { cacheResponse, DEGRADED_CACHE_SECONDS, fetchJsonWithTimeout, fetchWithDeadline, getSafeLimit, OPENALEX_CALLS } from './provider-runtime.ts';

const PAGE_SIZE = 50;
const CITATION_GRAPH_CACHE_SECONDS = 7 * 24 * 60 * 60;

// Abstracts are rebuilt only for the papers a relation keeps, after the sort and
// the cut: up to 80 works arrive for 16 kept, and rebuilding the rest spent
// about 2 ms of a cold graph's 10 ms CPU budget on text nobody received.
function withAbstracts(papers: Paper[], works: OpenAlexWork[]) {
  const byId = new Map(works.map(work => [String(work.id).split('/').pop(), work]));
  return papers.map(paper => {
    const work = paper.openAlexId ? byId.get(paper.openAlexId) : undefined;
    return work ? { ...paper, abstract: usableOpenAlexAbstract(work).slice(0, 4000) } : paper;
  });
}

function mapCitationGraphWork(work: OpenAlexWork | null): Paper | null {
  if (!work?.id || !work?.title) return null;
  const doi = normalizeCitationDoi(work.doi || work.ids?.doi);
  const openAlexId = String(work.id).split('/').pop();
  const bestLocation = work.best_oa_location || work.primary_location || {};
  const publicationType = work.type || 'article';
  return {
    id: doi || `openalex:${openAlexId}`,
    openAlexId,
    sources: { primary: 'openalex', enrichedBy: ['opencitations'] },
    title: work.title,
    abstract: '',
    authors: (work.authorships || []).slice(0, 20).map(authorship => ({
      id: String(authorship.author?.id || '').split('/').pop() || undefined,
      name: authorship.author?.display_name || '',
    })).filter(author => author.name),
    doi: doi || undefined,
    year: work.publication_year,
    published: work.publication_date || (work.publication_year ? `${work.publication_year}-01-01` : ''),
    journal: work.primary_location?.source?.display_name,
    publicationType,
    publicationStatus: openAlexPublicationStatus(work),
    peerReviewed: openAlexPeerReviewed(work),
    workingPaper: openAlexIsWorkingPaper(work) || undefined,
    openAccess: Boolean(work.open_access?.is_oa || bestLocation.pdf_url),
    pdfUrl: bestLocation.pdf_url || undefined,
    landingPageUrl: bestLocation.landing_page_url || (doi ? `https://doi.org/${doi}` : work.id),
    citationCount: Number.isFinite(work.cited_by_count) ? work.cited_by_count! : 0,
    citationCountKnown: Number.isFinite(work.cited_by_count),
    concepts: (work.concepts || []).filter(concept => (concept.score ?? 1) > 0).slice(0, 8),
    topics: (work.topics || []).slice(0, 3),
    primaryTopic: work.primary_topic || null,
  };
}

function mapOpenCitationsMetaWork(work: Record<string, string> | null): Paper | null {
  const doi = extractCitationDoi(work?.id);
  if (!doi || !work?.title) return null;
  const openAlexId = extractCitationOpenAlexId(work.id);
  const publicationType = String(work.type || 'article').toLowerCase().replace(/\s+/g, '-');
  const authorNames = String(work.author || '').split(';').map(author => author
    .replace(/\s*\[[^\]]*\]\s*$/, '')
    .trim()).filter(Boolean);
  const venue = String(work.venue || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  const year = Number.parseInt(String(work.pub_date || '').slice(0, 4), 10);
  return {
    id: doi,
    openAlexId: openAlexId || undefined,
    sources: { primary: 'opencitations', enrichedBy: [] },
    title: work.title,
    abstract: '',
    authors: authorNames.slice(0, 20).map(name => ({ name })),
    doi,
    year: Number.isFinite(year) ? year : undefined,
    published: work.pub_date || '',
    journal: venue || undefined,
    publisher: String(work.publisher || '').replace(/\s*\[[^\]]*\]\s*$/, '').trim() || undefined,
    publicationType,
    publicationStatus: publicationType === 'preprint' ? 'preprint' : 'published',
    peerReviewed: publicationType !== 'preprint',
    landingPageUrl: `https://doi.org/${doi}`,
    citationCount: 0,
    citationCountKnown: false,
  };
}

const CITATION_GRAPH_OPENALEX_SELECT = [
  'id',
  'doi',
  'ids',
  'title',
  'abstract_inverted_index',
  'authorships',
  'publication_year',
  'publication_date',
  'type',
  'primary_location',
  'best_oa_location',
  'open_access',
  'cited_by_count',
  'concepts',
  'topics',
  'primary_topic',
].join(',');

async function fetchOpenAlexCurrentWork(doi: string, env: WorkerEnv) {
  const url = addOpenAlexCredentials(
    new URL(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`),
    env,
  );
  url.searchParams.set('select', 'id,referenced_works,cited_by_count');
  try {
    return { work: await fetchOpenAlexJsonWithFallback<OpenAlexWork>(url, env, 6500), failed: false };
  } catch (error) {
    // A DOI OpenAlex has never heard of is an answer, and the graph built without
    // it is the real one. Anything else is an outage, and the difference decides
    // whether the result may own its cache entry for a week.
    return { work: null, failed: (error as UpstreamError)?.status !== 404 };
  }
}

async function fetchOpenAlexWorksByFilter(filterName: string, values: Array<string | undefined>, env: WorkerEnv, paged: boolean) {
  const uniqueValues = [...new Set(values.filter(Boolean))];
  const batchSize = paged ? PAGE_SIZE : 20;
  const chunks = [];
  for (let index = 0; index < uniqueValues.length; index += batchSize) {
    chunks.push(uniqueValues.slice(index, index + batchSize));
  }
  const batches = await Promise.allSettled(chunks.map(async chunk => {
    const url = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
    url.searchParams.set('filter', `${filterName}:${chunk.join('|')}`);
    url.searchParams.set('per-page', String(chunk.length));
    url.searchParams.set('select', CITATION_GRAPH_OPENALEX_SELECT);
    const payload = await fetchOpenAlexJsonWithFallback<{ results?: OpenAlexWork[] }>(url, env, 7500);
    return payload?.results || [];
  }));
  // A rejected batch is a shorter answer, and until now it was a shorter answer
  // that looked exactly like a complete one -- and got cached for seven days.
  return {
    works: batches.flatMap(batch => batch.status === 'fulfilled' ? batch.value : []),
    failed: batches.some(batch => batch.status === 'rejected'),
  };
}

async function fetchOpenCitationsMetadata(connections: CitationConnection[], env: WorkerEnv, limit: number) {
  const dois = [...new Set(connections.map(item => item.doi).filter(Boolean))].slice(0, limit);
  const chunks = [];
  for (let index = 0; index < dois.length; index += 5) chunks.push(dois.slice(index, index + 5));
  const headers: Record<string, string> = { accept: 'application/json' };
  if (env.OPENCITATIONS_ACCESS_TOKEN) headers.authorization = env.OPENCITATIONS_ACCESS_TOKEN;
  const batches = await Promise.allSettled(chunks.map(chunk => {
    const ids = chunk.map(doi => `doi:${encodeURIComponent(doi!)}`).join('__');
    return fetchJsonWithTimeout<Array<Record<string, string>>>(`https://api.opencitations.net/meta/v1/metadata/${ids}`, { headers }, 9000);
  }));
  const papers = batches
    .flatMap(batch => batch.status === 'fulfilled' ? batch.value : [])
    .map(mapOpenCitationsMetaWork)
    .filter(Boolean);
  return { papers, failed: batches.some(batch => batch.status === 'rejected') };
}

async function resolveCitationConnections(connections: CitationConnection[], env: WorkerEnv, limit: number, relation: string, paged = false) {
  const candidates = paged ? connections : connections.slice(0, Math.min(40, limit * 5));
  const openAlexIds = candidates.map(item => item.openAlexId).filter(Boolean);
  const doisWithoutOpenAlexId = candidates.filter(item => !item.openAlexId).map(item => item.doi).filter(Boolean);
  const [byId, byDoi] = await Promise.all([
    fetchOpenAlexWorksByFilter('openalex_id', openAlexIds, env, paged),
    fetchOpenAlexWorksByFilter('doi', doisWithoutOpenAlexId, env, paged),
  ]);
  let failed = byId.failed || byDoi.failed;
  const works = [...byId.works, ...byDoi.works];
  let mapped = deduplicateCitationGraphPapers(works.map(mapCitationGraphWork).filter(Boolean), candidates.length);
  if (mapped.length < limit) {
    const unresolved = candidates.filter(candidate => !mapped.some(paper => candidate.openAlexId
      ? paper.openAlexId === candidate.openAlexId : paper.doi === candidate.doi));
    const metadata = await fetchOpenCitationsMetadata(unresolved, env, paged ? PAGE_SIZE : 16);
    failed ||= metadata.failed;
    mapped = deduplicateCitationGraphPapers([...mapped, ...metadata.papers], candidates.length);
  }
  mapped.sort((paperA, paperB) => {
    if (relation === 'citation') {
      return (paperB.year || 0) - (paperA.year || 0)
        || (paperB.citationCount || 0) - (paperA.citationCount || 0);
    }
    return (paperB.citationCount || 0) - (paperA.citationCount || 0)
      || (paperB.year || 0) - (paperA.year || 0);
  });
  return { papers: withAbstracts(mapped.slice(0, limit), works), failed };
}

async function fetchOpenAlexCitingWorks(openAlexId: string | undefined, env: WorkerEnv, limit: number, cursor: string | null) {
  if (!openAlexId) return { papers: [], cursor: null };
  const url = openAlexCitingWorksUrl([openAlexId], env);
  url.searchParams.set('per-page', String(cursor ? PAGE_SIZE : Math.min(40, limit * 4)));
  url.searchParams.set('select', CITATION_GRAPH_OPENALEX_SELECT);
  if (cursor) url.searchParams.set('cursor', cursor);
  const payload = await fetchOpenAlexJsonWithFallback<{ results?: OpenAlexWork[]; meta?: { next_cursor?: string } }>(url, env, 7500);
  const works = payload?.results || [];
  const next = works.length === PAGE_SIZE ? payload.meta?.next_cursor ?? null : null;
  return { cursor: next, papers: withAbstracts(deduplicateCitationGraphPapers(works.map(mapCitationGraphWork).filter(Boolean), limit), works) };
}

// `partial` and `degraded` are not the same thing, and conflating them is what
// made this fault hard to see. `partial` says the answer was assembled from more
// than one provider -- which is also what a healthy, heavily cited paper looks
// like, because past three hundred citations the route asks OpenAlex on purpose.
// `degraded` says something upstream failed. Only the second one is a reason to
// refuse the seven-day TTL.
function citationGraphCacheSeconds(payload: { degraded?: boolean }) {
  return payload?.degraded ? DEGRADED_CACHE_SECONDS : CITATION_GRAPH_CACHE_SECONDS;
}

async function fetchOpenCitationsRows(doi: string, relation: string, env: WorkerEnv, signal?: AbortSignal) {
  const url = new URL(`https://api.opencitations.net/index/v2/${relation}/doi:${encodeURIComponent(doi)}`);
  url.searchParams.set('format', 'json');
  if (relation === 'citations') url.searchParams.set('sort', 'desc(creation)');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (env.OPENCITATIONS_ACCESS_TOKEN) headers.authorization = env.OPENCITATIONS_ACCESS_TOKEN;
  const response = await fetchWithDeadline(url, { headers, signal }, 7500);
  if (!response.ok) throw new Error(`OpenCitations returned ${response.status}`);
  // The index returns the entire relation, including for highly cited papers.
  const rows = await readBoundedJson<CitationRow[]>(response, 4 * 1024 * 1024, {
    tooLarge: () => new Error('OpenCitations index response too large'),
    invalid: () => new Error('Invalid OpenCitations index response'),
  });
  if (!Array.isArray(rows)) throw new Error('Expected OpenCitations rows');
  return rows;
}

export async function handleCitationGraph(request: Request, env: WorkerEnv, identity?: Pick<VerifiedIdentity, 'uid'> | null) {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get('origin') || '';
  if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
  const doi = normalizeCitationDoi(requestUrl.searchParams.get('doi'));
  if (!/^10\.\d{4,9}\/.+/.test(doi) || doi.length > 300) {
    return json({ error: 'Invalid DOI' }, 400, corsHeaders(origin, env));
  }
  const pageParam = requestUrl.searchParams.get('page');
  const page = Number(pageParam ?? 0);
  const paged = pageParam !== null;
  const cursor = paged ? (page === 1 ? '*' : requestUrl.searchParams.get('cursor')) : null;
  if (paged && (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * PAGE_SIZE)
    || (cursor && (cursor.length > 2048 || /\s/.test(cursor))))) {
    return json({ error: 'Invalid graph page' }, 400, corsHeaders(origin, env));
  }
  const offset = (page - 1) * PAGE_SIZE;
  const limit = paged ? PAGE_SIZE : getSafeLimit(requestUrl.searchParams.get('limit'), 8, 10);

  return cacheResponse(request, origin, env, citationGraphCacheSeconds, async () => {
    const current = fetchOpenAlexCurrentWork(doi, env);
    // OpenCitations returns a relation whole: past 300 citations it can outlast the
    // deadline on every page, so OpenAlex answers those citations instead.
    const skipCitingIndex = (work: OpenAlexWork | null) => (work?.cited_by_count ?? 0) > 300;
    // A page starts the citing index beside the work lookup, so a slow OpenAlex
    // does not add its deadline to OpenCitations' inside the reader's twelve
    // seconds. Past 300 the answer is not waited for and its download is dropped.
    // The compact graph still asks only once it knows, which spares the request.
    const unwanted = new AbortController();
    const citingIndex = paged ? fetchOpenCitationsRows(doi, 'citations', env, unwanted.signal) : null;
    citingIndex?.catch(() => {});
    const index = Promise.allSettled([
      fetchOpenCitationsRows(doi, 'references', env),
      current.then(({ work }) => {
        if (!skipCitingIndex(work)) return citingIndex ?? fetchOpenCitationsRows(doi, 'citations', env);
        unwanted.abort();
        return [];
      }),
    ]);
    const { work: currentWork, failed: currentWorkFailed } = await current;
    const currentOpenAlexId = currentWork?.id?.split('/').pop();
    const readCitingPage = () => fetchOpenAlexCitingWorks(currentOpenAlexId, env, limit, cursor).then(
      result => ({ ...result, failed: false }),
      () => ({ papers: [], cursor: null, failed: true }),
    );
    const citingRequest = paged && cursor && currentOpenAlexId ? readCitingPage() : null;
    const [referenceResult, citationResult] = await index;

    let partial = referenceResult.status === 'rejected' || citationResult.status === 'rejected';
    // The worst case this exists for did not even set `partial`: a transient
    // failure of the `works/doi:` lookup left `currentWork` null, and if
    // OpenCitations was empty too the route answered `{references: [],
    // citations: [], partial: false}` -- and cached that for a week.
    let degraded = currentWorkFailed || partial;
    let referenceConnections: CitationConnection[] = normalizeCitationRows(
      referenceResult.status === 'fulfilled' ? referenceResult.value : [],
      'reference',
      doi,
    );
    const citationConnections: CitationConnection[] = normalizeCitationRows(
      citationResult.status === 'fulfilled' ? citationResult.value : [],
      'citation',
      doi,
    );

    const referenceCount = Math.max(referenceConnections.length,
      paged || !referenceConnections.length ? currentWork?.referenced_works?.length ?? 0 : 0);
    if ((paged || !referenceConnections.length) && currentWork?.referenced_works?.length) {
      const known = new Set(referenceConnections.map(row => row.openAlexId));
      referenceConnections = referenceConnections.concat(currentWork.referenced_works.map(id => ({
        openAlexId: String(id).split('/').pop(),
        doi: '',
        relation: 'reference',
      })).filter(row => !known.has(row.openAlexId)));
      partial = true;
    }

    const compactFallback = !paged && (skipCitingIndex(currentWork) || !citationConnections.length);
    const slice = (rows: CitationConnection[]) => {
      if (!paged) return rows;
      const key = (row: CitationConnection) => row.openAlexId || row.doi || '';
      return rows.sort((a, b) => key(a).localeCompare(key(b))).slice(offset, offset + PAGE_SIZE);
    };
    const [resolvedReferences, resolvedCitations, citingPage] = await Promise.all([
      resolveCitationConnections(slice(referenceConnections), env, limit, 'reference', paged),
      resolveCitationConnections(slice(citationConnections), env, limit, 'citation', paged),
      citingRequest ?? (compactFallback ? readCitingPage() : { papers: [], cursor: null, failed: false }),
    ]);
    const references = resolvedReferences.papers;
    const citations = deduplicateCitationGraphPapers([...resolvedCitations.papers, ...citingPage.papers],
      resolvedCitations.papers.length + citingPage.papers.length);
    degraded ||= resolvedReferences.failed || resolvedCitations.failed || citingPage.failed;
    if (skipCitingIndex(currentWork) || citingPage.papers.length) partial = true;
    // Which sections the next page can add to, so the reader's list only
    // waits for papers where some can arrive.
    const moreReferences = offset + PAGE_SIZE < referenceConnections.length;
    const moreCitations = offset + PAGE_SIZE < citationConnections.length || Boolean(citingPage.cursor);
    const more = moreReferences || moreCitations;

    return {
      ...(paged && { nextPage: more
        ? { page: page + 1, cursor: citingPage.cursor, references: moreReferences, citations: moreCitations }
        : null }),
      references,
      citations,
      counts: {
        references: referenceCount,
        citations: Math.max(citationConnections.length, Number(currentWork?.cited_by_count) || 0),
      },
      source: partial ? 'opencitations+openalex' : 'opencitations',
      partial,
      degraded,
    };
  }, {
    identity,
    // Exploration: the graph is a reader looking further from a paper, and it
    // spends six units where a feed page spends one.
    openAlexBudget: { units: OPENALEX_CALLS.citationGraph, tier: 'exploration', kind: 'graph' },
    // The DOI reaching upstream is the normalized one -- lowercased, stripped of
    // its `doi.org` prefix and of trailing punctuation -- so keying on the raw one
    // made every capitalisation of the same DOI a separate miss worth up to six
    // billed OpenAlex calls. Same for a `limit` that `getSafeLimit` clamps to ten.
    canonicalParams: paged ? { doi, page, cursor } : { doi, limit: String(limit) },
  });
}
