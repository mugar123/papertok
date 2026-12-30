import type { Paper } from '../models/paper.ts';
interface GraphDependencies { fetchPapersByDois?: typeof fetchPapersByDois; findOpenAccessCopy?: typeof findOpenAccessCopy; authenticatedWorkerFetch?: typeof authenticatedWorkerFetch; apiBase?: string }
export interface GraphPage { page: number; cursor?: string | null; references?: boolean; citations?: boolean }
interface GraphPayload { nextPage?: GraphPage | null; references?: Partial<Paper>[]; citations?: Partial<Paper>[]; counts?: { references?: number; citations?: number }; source?: string; partial?: boolean; degraded?: boolean }
export type CitationGraph = ReturnType<typeof mapCitationGraphPayload>;

import { PaperBuilder } from './paper-builder.ts';
import { isDesktop } from './desktop.ts';
import { deduplicateCitationGraphPapers, normalizeCitationDoi } from '../utils/citation-graph.ts';
import { createSessionCache } from '../utils/session-cache.ts';
import { fetchPapersByDois } from './open-alex-service.ts';
import { findOpenAccessCopy } from './unpaywall-service.ts';
import { authenticatedWorkerFetch } from './worker-api-client.ts';

const CACHE = createSessionCache<{ data: CitationGraph; timestamp: number }>({ maxEntries: 64 });
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Requests that have not answered yet, keyed like the cache.
 *
 * StrictMode mounts the sheet, tears it down and mounts it again, so two views
 * ask for the same neighbourhood in the same millisecond — and `/citation-graph`
 * reserves seven OpenAlex calls per request. The cache only holds answers, so
 * without this the pair costs fourteen. Only successes are remembered: a
 * rejection leaves the key clear so the next view can ask again.
 */
const IN_FLIGHT = new Map<string, Promise<CitationGraph>>();

const MISSING_ABSTRACTS = new Set([
  '',
  'abstract unavailable.',
  'no abstract available.',
  'no summary available.',
  'resumen no disponible.',
]);

function hasSourcedAbstract(value: unknown) {
  return !MISSING_ABSTRACTS.has(String(value || '').trim().toLowerCase());
}

function mergeHydratedPaper(paper: Paper, openAlexPaper: Paper | null, openCopy: Awaited<ReturnType<typeof findOpenAccessCopy>>) {
  const enrichedBy = new Set(paper?.sources?.enrichedBy || []);
  if (openAlexPaper) enrichedBy.add('openalex');
  if (openCopy) enrichedBy.add('unpaywall');

  const hydrated: Paper = {
    ...paper,
    sources: {
      primary: paper?.sources?.primary || 'opencitations',
      enrichedBy: [...enrichedBy],
    },
    citationMetadataResolved: true,
  };

  if (openAlexPaper) {
    const preferEnrichedAbstract = !hasSourcedAbstract(paper?.abstract)
      && hasSourcedAbstract(openAlexPaper.abstract);
    const fields = [
      'journal',
      'publisher',
      'publicationType',
      'publicationStatus',
      'peerReviewed',
      'published',
      'year',
      'citationCount',
      'citationCountKnown',
      'concepts',
      'categories',
      'keywords',
    ] as const;
    fields.forEach(<K extends typeof fields[number]>(field: K) => {
      const value = openAlexPaper[field];
      const missing = hydrated[field] === undefined
        || hydrated[field] === null
        || hydrated[field] === ''
        || (Array.isArray(hydrated[field]) && hydrated[field].length === 0);
      if (missing && value !== undefined && value !== null && value !== '') hydrated[field] = value;
    });
    if (preferEnrichedAbstract) hydrated.abstract = openAlexPaper.abstract;
    if ((!hydrated.authors || hydrated.authors.length === 0) && openAlexPaper.authors?.length) {
      hydrated.authors = openAlexPaper.authors;
    }
    if (!hydrated.landingPageUrl && openAlexPaper.landingPageUrl) {
      hydrated.landingPageUrl = openAlexPaper.landingPageUrl;
    }
    if (openAlexPaper.openAccess === true) {
      hydrated.openAccess = true;
      hydrated.pdfUrl = hydrated.pdfUrl || openAlexPaper.pdfUrl;
    }
  }

  if (openCopy) {
    hydrated.openAccess = true;
    hydrated.openAccessPdfUrl = openCopy.pdfUrl || hydrated.openAccessPdfUrl;
    hydrated.landingPageUrl = hydrated.landingPageUrl || openCopy.landingPageUrl || '';
    hydrated.accessSource = openCopy.accessSource || 'unpaywall';
    hydrated.license = openCopy.license || hydrated.license;
  }

  return hydrated;
}

export async function hydrateCitationGraphPaper(paper: Paper, dependencies: GraphDependencies = {}) {
  const doi = getCitationGraphDoi(paper);
  if (!doi) return paper;

  const fetchPapers = dependencies.fetchPapersByDois || fetchPapersByDois;
  const findOpenCopy = dependencies.findOpenAccessCopy || findOpenAccessCopy;
  const [openAlexResult, accessResult] = await Promise.allSettled([
    fetchPapers([doi]),
    findOpenCopy(doi),
  ]);
  const openAlexPaper = openAlexResult.status === 'fulfilled'
    ? openAlexResult.value?.find(candidate => normalizeCitationDoi(candidate?.doi) === doi) || null
    : null;
  const openCopy = accessResult.status === 'fulfilled' ? accessResult.value : null;
  return mergeHydratedPaper(paper, openAlexPaper, openCopy);
}

export function getCitationGraphDoi(paper: Partial<Paper> | null | undefined) {
  const doi = normalizeCitationDoi(paper?.doi);
  return /^10\.\d{4,9}\/.+/.test(doi) ? doi : '';
}

export function mapCitationGraphPayload(payload: GraphPayload | null) {
  const desktop = isDesktop();
  const mapPapers = (items: Partial<Paper>[] | undefined) => (Array.isArray(items) ? items : []).map(item => {
    const paper = PaperBuilder.create(item);
    // The Worker keys a row by DOI when possible and sends its OpenAlex id separately.
    if (desktop && typeof item?.openAlexId === 'string' && /^W\d+$/i.test(item.openAlexId)) {
      paper.openAlexId = item.openAlexId.toUpperCase();
    }
    return paper;
  });
  return {
    nextPage: payload?.nextPage ?? null,
    references: mapPapers(payload?.references),
    citations: mapPapers(payload?.citations),
    counts: {
      references: Math.max(0, Number(payload?.counts?.references) || 0),
      citations: Math.max(0, Number(payload?.counts?.citations) || 0),
    },
    source: payload?.source || 'opencitations',
    partial: Boolean(payload?.partial),
    // `partial` means one source completed the other; `degraded` means a source
    // failed and what came back is short. Dropping it here left the sheet
    // unable to tell a small neighbourhood from a broken one.
    degraded: Boolean(payload?.degraded),
  };
}

export function citationGraphExportPapers(graph: CitationGraph): Partial<Paper>[] {
  return [...graph.references, ...graph.citations];
}

/** A retried page can keep the later pages only while their provider cursor is still valid. */
export function storeCitationGraphPage(pages: CitationGraph[], index: number, page: CitationGraph) {
  const prior = pages[index]?.nextPage;
  const keepTail = prior && prior.page === page.nextPage?.page && prior.cursor === page.nextPage.cursor;
  return [...pages.slice(0, index), page, ...(keepTail ? pages.slice(index + 1) : [])];
}

export function combineCitationGraphPages(pages: CitationGraph[]): CitationGraph | undefined {
  if (pages.length < 2) return pages[0];
  const merge = (key: 'references' | 'citations') => {
    const rows = pages.flatMap(page => page[key]);
    return deduplicateCitationGraphPapers(rows, rows.length);
  };
  return {
    ...pages[pages.length - 1],
    references: merge('references'),
    citations: merge('citations'),
    counts: {
      references: Math.max(...pages.map(page => page.counts.references)),
      citations: Math.max(...pages.map(page => page.counts.citations)),
    },
    degraded: pages.some(page => page.degraded),
    partial: pages.some(page => page.partial),
  };
}

async function requestCitationGraph(doi: string, selection: number | GraphPage, cacheKey: string, dependencies: GraphDependencies) {
  const workerFetch = dependencies.authenticatedWorkerFetch || authenticatedWorkerFetch;
  const configured = dependencies.apiBase ?? import.meta.env?.VITE_PAPER_API_BASE_URL;
  const apiBase = configured?.replace(/\/$/, '');
  if (!apiBase) throw new Error('Citation graph API is not configured');

  const url = new URL(`${apiBase}/citation-graph`);
  url.searchParams.set('doi', doi);
  if (typeof selection === 'number') url.searchParams.set('limit', String(selection));
  else {
    url.searchParams.set('page', String(selection.page));
    if (selection.cursor) url.searchParams.set('cursor', selection.cursor);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await workerFetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Citation graph API error: ${response.status}`);
    // The body is read inside the try, so the deadline still covers it: a
    // Worker that answers its headers and then stops is still bounded.
    const data = mapCitationGraphPayload(await response.json());
    if (!data.degraded) CACHE.set(cacheKey, { data, timestamp: Date.now() });
    return data;
  } finally {
    clearTimeout(timeoutId);
  }
}

function cachedAnswer(cacheKey: string) {
  const cached = CACHE.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.timestamp >= CACHE_TTL_MS) {
    CACHE.delete(cacheKey);
    return null;
  }
  return cached.data;
}

/** The pages already answered for a paper, from the first up to the first one missing. */
export function cachedCitationGraphPages(paper: Partial<Paper>): CitationGraph[] {
  const doi = getCitationGraphDoi(paper);
  const pages: CitationGraph[] = [];
  let next: GraphPage | null | undefined = doi ? { page: 1 } : null;
  while (next?.page === pages.length + 1) {
    const answer = cachedAnswer(JSON.stringify([doi, next]));
    if (!answer) break;
    pages.push(answer);
    next = answer.nextPage;
  }
  return pages;
}

export async function getCitationGraph(paper: Partial<Paper>, limit: number | GraphPage = 8, dependencies: GraphDependencies = {}) {
  const doi = getCitationGraphDoi(paper);
  if (!doi) return null;

  const selection = typeof limit === 'number' ? Math.max(1, Math.min(10, Number(limit) || 8)) : limit;
  const cacheKey = JSON.stringify([doi, selection]);
  const cached = cachedAnswer(cacheKey);
  if (cached) return cached;

  const alreadyAsked = IN_FLIGHT.get(cacheKey);
  if (alreadyAsked) return alreadyAsked;

  const request = requestCitationGraph(doi, selection, cacheKey, dependencies)
    .finally(() => { IN_FLIGHT.delete(cacheKey); });
  IN_FLIGHT.set(cacheKey, request);
  return request;
}
