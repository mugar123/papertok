import type { Paper } from '../models/paper.ts';
import type { PaperSearchFilters } from './adapters/index.ts';

import { OpenAlexAdapter } from './adapters/open-alex-adapter.ts';
import { OPENALEX_SEARCH_TYPES } from '../utils/open-alex-work.ts';
import type { OpenReviewNote } from './open-review-service.ts';
import { searchPapers as searchArxivPapers } from './arxiv-service.ts';
import { mapOpenReviewNote } from './open-review-service.ts';
import { fetchWorkerSourceJson } from './worker-api-client.ts';
import { mergeRankedPapers } from './paper-search-merge.ts';
import { PaperBuilder } from './paper-builder.ts';
import { fetchOpenReviewPaper, findArxivPaper, findDoiPaper } from './paper-lookup.ts';
import { normalizeSearchText } from '../utils/search-relevance.ts';
import { getPaperKey, normalizeArxivId, normalizeDoi, normalizeOpenReviewId } from '../utils/public-navigation.ts';
import { settleWithin } from '../utils/async-timing.ts';

/**
 * The papers section of the search page and the palette: three sources, one list.
 *
 * OpenAlex alone used to answer it, and OpenAlex alone cannot: its record for
 * arXiv 2307.09288 (W4384918448) carries somebody else's title, so no query
 * for "llama 2" can surface the Llama 2 paper through it, however the results
 * are ranked. arXiv answers `all:"llama 2"` with the paper in third place. So
 * arXiv is asked alongside, its answer merged through `PaperBuilder.deduplicate`
 * -- the same record from both sides becomes one paper, DOI or arXiv id first,
 * title-and-author last -- and the merged list is ranked by title match
 * (`rankPaperSearchResults`) before the slice.
 *
 * Failure stays graceful in both directions. arXiv is bounded by its own
 * deadline and never blocks the OpenAlex answer; a dead OpenAlex still leaves
 * whatever the others found. If no matching papers remain and OpenAlex or
 * arXiv failed, the call rejects so readers can retry. OpenAlex errors retain
 * their rate-limit and budget information.
 *
 * arXiv's cost is real -- the Worker keeps one request every three seconds for
 * the whole app -- and this adds at most one per debounced search, deduplicated
 * in flight by the tab's lane and cached an hour at the edge.
 *
 * OpenReview is the third source because a workshop paper or a submission with
 * no arXiv copy exists nowhere else: "Position: AI Development Should
 * Prioritize Cognitive Security" (ICLR 2026 AIWILD, forum 5pShDP8LSm) is in
 * neither OpenAlex nor arXiv. It is asked like arXiv, under its own deadline,
 * and its failure costs only its own papers. An identifier is not sent to it:
 * its search matches text, and a DOI or an arXiv id names a paper the other
 * two resolve.
 *
 * A pasted OpenReview link or `openreview:` id is the reverse case: it names
 * one submission that only OpenReview can answer for, so it is looked up by
 * id and the other two are not asked, since they would match its text against
 * titles. Its failure rejects, as there is nothing else to show, and names
 * OpenReview as the provider that failed.
 *
 * A pasted arXiv link or id (`arxiv.org/abs/2307.09288`, `/pdf/…`, `/html/…`,
 * `arXiv:2307.09288`, `10.48550/arXiv.2307.09288`, `hep-th/9901001`) is the
 * same case for arXiv: as text, the link matched nothing, because OpenAlex
 * and arXiv's `all:"…"` compare it with titles and abstracts. It is looked up by id through `findArxivPaper`
 * (arXiv and OpenAlex at once, the first record either holds), and its
 * failure names arXiv as the provider. A bare id may be text someone meant to
 * search, so it is looked up beside the text search, and the paper it names
 * leads the results when there is one.
 *
 * Any other DOI (`10.1038/nature14539`, `doi:…`, a doi.org link) is the same
 * case again: as text, OpenAlex matched `10.1038/nature14539` against titles
 * and abstracts, 22,398 works on 2026-12-14, while
 * `works/doi:10.1038/nature14539` is the paper. It is looked up the way
 * the paper page opens a DOI (`findDoiPaper`), from OpenAlex alone, its paper
 * is the whole answer, and its failure names OpenAlex. A DOI inside longer
 * text is text.
 */
export const PAPER_SEARCH_LIMIT = 10;
export const ARXIV_SEARCH_LIMIT = 10;
// Measured 2026-09-22 through the Worker: 0.9 s warm, 5 s on a cold relevance
// query. Under the 6 s the callers give the whole papers section.
export const ARXIV_SEARCH_TIMEOUT_MS = 5_000;
const OPENREVIEW_SEARCH_LIMIT = 10;
// Measured 2026-11-10 through the Worker: 0.8 to 1.0 s on uncached queries.
export const OPENREVIEW_SEARCH_TIMEOUT_MS = 5_000;

const openAlexAdapter = new OpenAlexAdapter();

const ARXIV_LINK = /^(?:https?:\/\/)?(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html|format)\/([^?#\s]+?)\/?(?:[?#]\S*)?$/i;
// Also arXiv's own "Cite as" line, `arXiv:2307.09288 [cs.CL]`.
const ARXIV_PREFIXED = /^arxiv:\s*(\S+?)(?:\s+\[[^\]\s]+\])?$/i;
// The DOI arXiv registers for every paper, `10.48550/arXiv.<id>`, bare, as
// `doi:` or as a doi.org link, query and fragment dropped.
const ARXIV_DOI = /^(?:doi:\s*|(?:https?:\/\/)?(?:dx\.)?doi\.org\/)?10\.48550\/arxiv\.([^?#\s]+?)(?:[?#]\S*)?$/i;

/**
 * The id part of a search that says it names an arXiv paper (a link, `arXiv:`
 * or arXiv's DOI), valid or not, without the punctuation or slash that ends it
 * in a copied reference (`arXiv:2307.09288.`, `…/arXiv.2307.09288/`): no arXiv
 * id ends in one.
 */
function arxivReference(text: string) {
  const id = (text.match(ARXIV_LINK) || text.match(ARXIV_PREFIXED) || text.match(ARXIV_DOI))?.[1];
  return id === undefined ? null : id.replace(/[.,;:)\]/]+$/, '');
}

// A doi.org link, whose query and fragment are not part of the DOI and whose
// path may be percent-encoded (`10.1016%2FS0140-6736%2820%2930183-5`).
const DOI_LINK = /^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\//i;
// What a copied reference leaves around a DOI: quotes or brackets before it,
// and after it their closing half, the sentence's `.`, `,`, `;` or `:`, or a
// link's closing slash. Some PDFs and pages also copy zero-width characters,
// which are never part of a DOI.
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const OPENING_MARKS = /^["'\u201C\u2018\u00AB([<]+/;
const CLOSING_PUNCTUATION = new Set(['.', ',', ';', ':', '/', '"', "'", '\u201D', '\u2019', '\u00BB']);
// Text that trails off (`…`, `..`, `...`), whatever closes it, was cut short:
// what is left can be another work's DOI.
const TRAILS_OFF = /(?:\u2026|\.{2,})["'\u201D\u2019\u00BB)\]>,;:./]*$/;
const BRACKETS: Record<string, string> = { ')': '(', ']': '[', '>': '<' };

/**
 * `doi` without the punctuation a copied reference ends it with. A closing
 * bracket goes only when the DOI opened none for it:
 * `10.1016/S0140-6736(20)30183-5` and SICI DOIs
 * (`…(199009)41:6<391::AID-ASI1>3.0.CO;2-9`) hold brackets of their own.
 */
function withoutClosingPunctuation(doi: string) {
  const count = (mark: string) => doi.split(mark).length - 1;
  const unopened: Record<string, number> = Object.fromEntries(
    Object.entries(BRACKETS).map(([closing, opening]) => [closing, count(closing) - count(opening)]),
  );
  let end = doi.length;
  while (end > 0) {
    const last = doi[end - 1];
    if (unopened[last] > 0) unopened[last] -= 1;
    else if (!CLOSING_PUNCTUATION.has(last)) break;
    end -= 1;
  }
  return doi.slice(0, end);
}

/**
 * The DOI a search names when that is all it is, lowercased (`normalizeDoi`),
 * or ''. Accepted: a bare DOI, `doi:` and doi.org links (dx. or www. too),
 * with or without their scheme, copied with quotes, brackets or closing
 * punctuation. A DOI that trails off is not one: it is searched as text, as
 * before DOIs were looked up. arXiv's own
 * DOIs (`10.48550/arXiv.<id>`) are not: `parseArxivSearch` reads them as an
 * arXiv id, and one it cannot read is searched as text.
 */
export function doiFromSearchText(value: unknown) {
  let text = String(value || '').replace(ZERO_WIDTH, '').trim().replace(OPENING_MARKS, '');
  const link = DOI_LINK.test(text);
  if (link) text = text.replace(DOI_LINK, '').replace(/[?#].*$/, '');
  // Read before decoding, so a link's encoded `%2E%2E` stays the DOI's own.
  if (TRAILS_OFF.test(text)) return '';
  // Trimmed before decoding: a link's encoded `%3A` or `%29` is the DOI's own.
  text = withoutClosingPunctuation(text);
  if (link) {
    try {
      text = decodeURIComponent(text);
    } catch {
      // A `%` that encodes nothing: the DOI grammar below decides.
    }
  }
  const doi = normalizeDoi(text);
  return doi.startsWith('10.48550/') ? '' : doi;
}

const validMonth = (mm: string) => Number(mm) >= 1 && Number(mm) <= 12;

// The archives arXiv's old-style ids (to March 2007) were filed under. The
// list is closed: arXiv answers any other `word/YYMMNNN` with an error entry.
const OLD_ARXIV_ARCHIVES = new Set([
  'acc-phys', 'adap-org', 'alg-geom', 'ao-sci', 'astro-ph', 'atom-ph', 'bayes-an', 'chao-dyn', 'chem-ph',
  'cmp-lg', 'comp-gas', 'cond-mat', 'cs', 'dg-ga', 'funct-an', 'gr-qc', 'hep-ex', 'hep-lat', 'hep-ph',
  'hep-th', 'math', 'math-ph', 'mtrl-th', 'nlin', 'nucl-ex', 'nucl-th', 'patt-sol', 'physics', 'plasm-ph',
  'q-alg', 'q-bio', 'quant-ph', 'solv-int', 'supr-con',
]);

/**
 * The arXiv id a search names, and whether the search said it was one (a link,
 * an `arXiv:` prefix or arXiv's DOI) rather than typed a bare id. Null when it
 * names none.
 *
 * Accepted: a link on arxiv.org (abstract, PDF, HTML or format page, query
 * and fragment dropped), an `arXiv:` id, arXiv's DOI `10.48550/arXiv.<id>`
 * (bare, `doi:` or a doi.org link) or a bare id. The id has to be one
 * arXiv could have issued: a modern `YYMM.N…` from 0704 on, with a real month
 * and the month's digit count (four after the dot until 1412, five from 1501),
 * so neither `2023.12345` nor a half-typed `2307.0928` is taken for one; an
 * old-style `archive/YYMMNNN` from 9108 to 0703, in one of arXiv's archives.
 * Its subject class is dropped (`math.AG/0601001` is `math/0601001`): arXiv
 * and OpenAlex know the paper only under the archive.
 */
export function parseArxivSearch(value: unknown) {
  const text = String(value || '').trim();
  const referenced = arxivReference(text);
  const explicit = referenced !== null;
  const normalized = normalizeArxivId(referenced ?? text);
  if (!normalized) return null;
  const modern = normalized.match(/^(\d{2})(\d{2})\.(\d+)/);
  if (modern) {
    const [, yy, mm, number] = modern;
    const yymm = `${yy}${mm}`;
    // Modern ids began in 0704 and cannot come from a later year than this one
    // (`9912.12345` is the 1990s, which had none).
    if (!validMonth(mm) || yymm < '0704' || yy > String(new Date().getUTCFullYear() % 100).padStart(2, '0') || /^0+$/.test(number) || (yymm >= '1501') !== (number.length === 5)) return null;
    return { arxivId: normalized, explicit };
  }
  const old = normalized.match(/^([a-z-]+)(?:\.[a-z0-9-]+)?\/((\d{2})(\d{2})(\d{3})(?:v\d+)?)$/);
  if (!old) return null;
  const [, archive, number, yy, mm, serial] = old;
  const yymm = `${yy}${mm}`;
  // Each month's numbering started at 001.
  if (!OLD_ARXIV_ARCHIVES.has(archive) || !validMonth(mm) || serial === '000' || (yymm < '9108' && yymm > '0703')) return null;
  return { arxivId: `${archive}/${number}`, explicit };
}

/** An arXiv id without its version or an old-style id's subject class. */
function canonicalArxivId(value: unknown) {
  return normalizeArxivId(value).replace(/v\d+$/, '').replace(/^([a-z-]+)\.[a-z-]+\//, '$1/');
}

/**
 * The error a failed lookup rejects with, named in the outage notice
 * (search-outage.ts) as the provider that failed, like OpenReview's for a
 * pasted OpenReview link. A provider's own error keeps what it carries, such
 * as OpenAlex's status and rate limit.
 */
function lookupError(lookup: { status: 'rejected'; reason: unknown } | { status: 'timed_out' }, searchSource: 'arxiv' | 'openalex') {
  const error = lookup.status === 'rejected' && lookup.reason instanceof Error
    ? lookup.reason
    : Object.assign(new Error(searchSource === 'arxiv' ? 'Could not look up the arXiv paper' : 'Could not look up the paper by its DOI', { cause: lookup.status === 'rejected' ? lookup.reason : undefined }), {
      name: lookup.status === 'timed_out' ? 'TimeoutError' : 'Error',
    });
  return Object.assign(error, { searchSource });
}

/** The arXiv id a search names (`parseArxivSearch`), or ''. */
export function arxivIdFromSearchText(value: unknown) {
  return parseArxivSearch(value)?.arxivId || '';
}

/**
 * What an empty papers answer means for a search that names an arXiv paper,
 * or null for any other search. The answer is empty only when arXiv was asked
 * and holds no such paper: a refused or timed-out lookup rejects instead
 * (`searchPapersAcrossSources`), and the empty state is not shown under an
 * outage. A link, `arXiv:` or DOI whose id looks like one but arXiv could
 * not have issued is searched as text, and this says why that found nothing.
 * It looks like one when it starts with a letter or digit, holds only letters,
 * digits, dots, hyphens and slashes, and has a digit, as every arXiv id does;
 * after `arXiv:.`, `arXiv: [cs.CL]` or `arXiv:hep-th/` no message could name
 * an id, so the ordinary empty state shows. `scope` is the search's open
 * section, or 'all'.
 */
export function arxivSearchMiss(value: unknown, scope = 'all') {
  // Only papers come from arXiv: another scope keeps its own empty state.
  if (scope !== 'all' && scope !== 'papers') return null;
  const text = String(value || '').trim();
  const search = parseArxivSearch(text);
  if (search) return `arXiv has no paper with the id ${search.arxivId}.`;
  const referenced = arxivReference(text);
  const idLike = referenced !== null && /^[a-z0-9][a-z0-9./-]*$/i.test(referenced) && /\d/.test(referenced);
  return idLike ? `${referenced} is not an arXiv id. arXiv ids look like 2307.09288 or hep-th/9901001.` : null;
}

/**
 * What an empty papers answer means for a search that is a DOI
 * (`doiFromSearchText`), or null for any other search. As for
 * `arxivSearchMiss`, the answer is empty only when OpenAlex was asked for that
 * DOI and holds no work with it; a refused or timed-out lookup rejects. `scope`
 * is the search's open section, or 'all'.
 */
export function doiSearchMiss(value: unknown, scope = 'all') {
  // Only papers come from the lookup: another scope keeps its own empty state.
  if (scope !== 'all' && scope !== 'papers') return null;
  const doi = doiFromSearchText(value);
  return doi ? `OpenAlex has no paper with the DOI ${doi}.` : null;
}

/**
 * The notes of an OpenReview answer worth showing as search results.
 *
 * `OpenReview.net/Archive` is where a profile owner files papers published
 * elsewhere, often under the owner's name alone: "Llama 2" came back twice,
 * under Sharan Narang and under Amjad Almahairi, beside the OpenAlex record
 * with the real author list, and the title-and-author deduplication cannot
 * join records whose first authors differ. A paper filed only there is not
 * found; whether one exists was not established.
 *
 * The Worker cuts to the limit before this runs, so a query whose first notes
 * are archive copies gets fewer than the limit. Dropping them in the Worker
 * (`isOpenReviewSubmission`) would also change what the feed harvests, which
 * is a decision of its own.
 */
export function openReviewSearchPapers(notes: OpenReviewNote[]) {
  return notes
    .filter(note => !String(note?.domain || '').toLowerCase().startsWith('openreview.net/archive'))
    .map(note => mapOpenReviewNote(note))
    .filter(paper => paper !== null);
}

export const DEFAULT_PAPER_SEARCH_PROVIDERS = Object.freeze({
  searchOpenAlex: (query: string, options: PaperSearchFilters) => openAlexAdapter.search(query, 1, { ...options, types: OPENALEX_SEARCH_TYPES, typeahead: true }),
  searchArxiv: (query: string, limit: number) => searchArxivPapers(query, 0, limit),
  searchOpenReview: async (query: string, limit: number) => {
    const data = await fetchWorkerSourceJson<{ notes?: OpenReviewNote[] }>('/sources/openreview', { q: query, limit }, { timeoutMs: OPENREVIEW_SEARCH_TIMEOUT_MS });
    return openReviewSearchPapers(data?.notes || []);
  },
  findOpenReviewPaper: (id: string) => fetchOpenReviewPaper(id, { timeoutMs: OPENREVIEW_SEARCH_TIMEOUT_MS }),
  findArxivPaper: (id: string, options?: { signal?: AbortSignal }) => findArxivPaper(id, options),
  findDoiPaper: (doi: string, options?: { signal?: AbortSignal }) => findDoiPaper(doi, options),
});

interface PaperSearchProviders {
  searchOpenAlex(query: string, options: PaperSearchFilters): Promise<Paper[] | { papers: Paper[] } | void>;
  searchArxiv(query: string, limit: number): Promise<Paper[] | { papers: Paper[] } | void>;
  // Optional so a caller that injects its own two sources asks nobody else.
  searchOpenReview?(query: string, limit: number): Promise<Paper[] | void>;
  findOpenReviewPaper?(id: string): Promise<Paper | null>;
  findArxivPaper?(id: string, options?: { signal?: AbortSignal }): Promise<Paper | null>;
  findDoiPaper?(doi: string, options?: { signal?: AbortSignal }): Promise<Paper | null>;
}

function papersFrom(value: Paper[] | { papers: Paper[] } | void) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.papers) ? value.papers : [];
}

export async function searchPapersAcrossSources(query: unknown, {
  signal,
  providers = DEFAULT_PAPER_SEARCH_PROVIDERS,
  arxivTimeoutMs = ARXIV_SEARCH_TIMEOUT_MS,
  openAlexTimeoutMs = 5_000,
  openReviewTimeoutMs = OPENREVIEW_SEARCH_TIMEOUT_MS,
  arxivLimit = ARXIV_SEARCH_LIMIT,
  limit = PAPER_SEARCH_LIMIT,
}: { signal?: AbortSignal; providers?: PaperSearchProviders; arxivTimeoutMs?: number; openAlexTimeoutMs?: number; openReviewTimeoutMs?: number; arxivLimit?: number; limit?: number } = {}) {
  const term = String(query || '').trim();
  if (!term) return [];

  const openReviewId = normalizeOpenReviewId(term);
  if (openReviewId) {
    const paper = await Promise.resolve(providers.findOpenReviewPaper?.(openReviewId)).catch((error: unknown) => {
      // The papers section is OpenAlex's in the outage notice (search-outage.ts);
      // this answer was OpenReview's alone, and the notice has to say so.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { searchSource: 'openreview' });
    });
    return paper ? [paper] : [];
  }

  // A link, an `arXiv:` id or arXiv's DOI says what it is: its paper is the whole answer.
  // A bare id may have been meant as text, so it is looked up beside the text
  // search, inside the same deadline, and its paper leads when there is one.
  const arxivSearch = parseArxivSearch(term);
  const findArxivPaper = providers.findArxivPaper;
  const arxivLookup = arxivSearch && findArxivPaper
    ? settleWithin(Promise.resolve().then(() => findArxivPaper(arxivSearch.arxivId, { signal })), arxivTimeoutMs)
    : null;
  if (arxivSearch?.explicit && arxivLookup) {
    const lookup = await arxivLookup;
    if (signal?.aborted) throw signal.reason;
    if (lookup.status === 'fulfilled') return lookup.value ? [lookup.value] : [];
    throw lookupError(lookup, 'arxiv');
  }

  // Any other DOI says what it is too, and only OpenAlex is asked for it,
  // under the deadline its text search would have had. Its request is
  // cancelled at that deadline, as the text search's is: otherwise it holds
  // its place in the OpenAlex queue for its own 8 s, and a retry, which
  // cancels the search before it starts the next, joins the request just as
  // it is cancelled and fails with it.
  const doi = doiFromSearchText(term);
  const findDoiPaper = providers.findDoiPaper;
  if (doi && findDoiPaper) {
    const lookupController = new AbortController();
    const lookupSignal = signal ? AbortSignal.any([signal, lookupController.signal]) : lookupController.signal;
    const lookup = await settleWithin(Promise.resolve().then(() => findDoiPaper(doi, { signal: lookupSignal })), openAlexTimeoutMs);
    if (lookup.status === 'timed_out') lookupController.abort(new DOMException('Paper search timed out', 'TimeoutError'));
    if (signal?.aborted) throw signal.reason;
    if (lookup.status === 'fulfilled') return lookup.value ? [lookup.value] : [];
    throw lookupError(lookup, 'openalex');
  }

  const openAlexController = new AbortController();
  const openAlexSignal = signal ? AbortSignal.any([signal, openAlexController.signal]) : openAlexController.signal;
  const comparableTitle = Boolean(normalizeSearchText(term)) && !getPaperKey(term);
  const [openAlex, arxiv, openReview] = await Promise.all([
    settleWithin(Promise.resolve().then(() => providers.searchOpenAlex(term, { signal: openAlexSignal, priority: true })), openAlexTimeoutMs)
      .then(result => {
        if (result.status === 'timed_out') openAlexController.abort(new DOMException('Paper search timed out', 'TimeoutError'));
        return result;
      }),
    settleWithin(Promise.resolve().then(() => providers.searchArxiv(term, arxivLimit)), arxivTimeoutMs),
    settleWithin(Promise.resolve().then(() => (comparableTitle ? providers.searchOpenReview?.(term, OPENREVIEW_SEARCH_LIMIT) : undefined)), openReviewTimeoutMs),
  ]);

  const openAlexPapers = openAlex.status === 'fulfilled' ? papersFrom(openAlex.value) : [];
  // arXiv before OpenReview: a submission both hold keeps arXiv's record.
  const otherPapers = [
    ...(arxiv.status === 'fulfilled' ? papersFrom(arxiv.value) : []),
    ...(openReview.status === 'fulfilled' ? papersFrom(openReview.value) : []),
  ];
  const results = mergeRankedPapers(term, openAlexPapers, otherPapers, { limit, minimumTitleScore: comparableTitle ? 80 : 0 });
  const named = arxivLookup ? await arxivLookup : null;
  if (signal?.aborted) throw signal.reason;
  if (named?.status === 'fulfilled' && named.value && arxivSearch) {
    // The paper the id names, once: `deduplicate` joins a text result that
    // shares its DOI or arXiv id into the first record, which is this one, and
    // the canonical id catches a record still filed under its subject class.
    const namedId = canonicalArxivId(arxivSearch.arxivId);
    const others = results.filter(paper => canonicalArxivId(paper.arxivId) !== namedId);
    return PaperBuilder.deduplicate([named.value, ...others]).slice(0, limit);
  }
  if (results.length === 0) {
    if (openAlex.status === 'rejected') throw openAlex.reason;
    if (openAlex.status === 'timed_out') throw new DOMException('Paper search timed out', 'TimeoutError');
    if (arxiv.status !== 'fulfilled') {
      throw Object.assign(new Error('Could not complete the arXiv paper search', { cause: arxiv.reason }), {
        name: arxiv.status === 'timed_out' ? 'TimeoutError' : 'Error',
        searchSource: 'arxiv',
      });
    }
    // Nothing matched as text either, so a refused lookup is the answer.
    if (named && named.status !== 'fulfilled') throw lookupError(named, 'arxiv');
  }
  return results;
}
