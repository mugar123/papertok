import type { Paper } from '../models/paper.ts';
import type { FullTextAnswer } from '../models/full-text.ts';
import { parseArxivHtml, parseJats, type FullText } from '../utils/full-text.ts';
import { createSessionCache } from '../utils/session-cache.ts';
import type { PassageBase } from '../utils/reader-passages.ts';
import { normalizeArxivFigureId } from './paper-figure-service.ts';
import { trustedWorkerUrl } from './worker-api-client.ts';

const PAPER_API_BASE = import.meta.env?.VITE_PAPER_API_BASE_URL?.replace(/\/$/, '') || '';
// Longer than the Worker's own deadline (worker/full-text.ts), so its answer arrives in time.
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * The parsed text, and the source document it was parsed from (null when there is no text). The
 * source, megabytes of markup, is kept only for a paper it was asked for; `undefined` when it was not.
 */
type Entry = { doc: FullText | null; base?: PassageBase | null; length: number };
const recent = createSessionCache<Entry>({
  maxEntries: 8,
  // Use the source length as a proxy for parsed size without serializing the document again.
  budget: { limit: 8 * 1024 * 1024, measure: entry => entry.length },
});
type Answer = { doc: FullText | null; failed: boolean };
type Lookup = { doc: FullText | null; base: PassageBase | null; failed: boolean };
/** `source`: a reader of the request asked for the source document, so the cache keeps it. */
type Pending = { promise: Promise<Lookup>; controller: AbortController; readers: number; wants: { source: boolean } };
const pending = new Map<string, Pending>();

export function fullTextQuery(paper: Partial<Paper> | null | undefined) {
  const query = new URLSearchParams();
  const arxivId = normalizeArxivFigureId(paper);
  const pmcid = String(paper?.pmcid || '').trim();
  const doi = String(paper?.doi || '').trim();
  if (arxivId) query.set('arxiv_id', arxivId);
  if (pmcid) query.set('fulltext_id', pmcid);
  if (doi) query.set('doi', doi);
  return query.size ? query : null;
}

function fullTextUrl(paper: Partial<Paper>) {
  const query = fullTextQuery(paper);
  return query && PAPER_API_BASE ? trustedWorkerUrl(`${PAPER_API_BASE}/resources/full-text?${query}`) : '';
}

/**
 * The text already parsed for this paper, ready for the viewer's first frame.
 * `undefined` when it was not asked for, or did not settle.
 */
export function recentFullText(paper: Partial<Paper>) {
  const url = fullTextUrl(paper);
  return url ? recent.get(url)?.doc : undefined;
}

/** A source document the Worker answered, parsed as the reader shows it; null when it is not a readable text. */
export function parseFullTextAnswer(answer: Pick<FullTextAnswer, 'format' | 'document' | 'url' | 'fullTextId' | 'source' | 'license'>): FullText | null {
  const doc = !answer.document || !answer.url ? null : answer.format === 'latexml'
    ? parseArxivHtml(answer.document, answer.url)
    : answer.format === 'jats' && answer.fullTextId
      ? parseJats(answer.document, answer.url, answer.fullTextId)
      : null;
  const usable = doc?.body.length ? doc : null;
  if (usable && answer.source) usable.source = answer.source;
  if (usable && !usable.license && answer.license) usable.license = answer.license;
  return usable;
}

/**
 * The paper's full text: `doc` is `null` when no provider publishes it as text,
 * and `failed` says the lookup could not tell (an outage, a refusal, no answer
 * in time), so the reader can say so and offer to ask again.
 */
export async function getFullText(paper: Partial<Paper>, signal?: AbortSignal): Promise<Answer> {
  const { doc, failed } = await lookUp(paper, signal, false);
  return { doc, failed };
}

/**
 * The source document of the text `getFullText` answers, as the Worker sent it: what My version's
 * passages are composed over. Null when there is no such text, or the lookup could not tell.
 */
export async function getFullTextSource(paper: Partial<Paper>, signal?: AbortSignal): Promise<PassageBase | null> {
  return (await lookUp(paper, signal, true)).base;
}

async function lookUp(paper: Partial<Paper>, signal: AbortSignal | undefined, source: boolean): Promise<Lookup> {
  if (signal?.aborted) return { doc: null, base: null, failed: true };
  const url = fullTextUrl(paper);
  if (!url) return { doc: null, base: null, failed: false };
  const known = recent.get(url);
  if (known && (!source || known.doc === null || known.base !== undefined)) return { doc: known.doc, base: known.base ?? null, failed: false };
  let request = pending.get(url);
  if (!request) {
    const controller = new AbortController();
    const wants = { source: false };
    const promise = loadFullText(url, controller.signal, wants).finally(() => {
      if (pending.get(url)?.controller === controller) pending.delete(url);
    });
    request = { promise, controller, readers: 0, wants };
    pending.set(url, request);
  }
  if (source) request.wants.source = true;
  const shared = request;
  shared.readers += 1;
  return new Promise(resolve => {
    let settled = false;
    const finish = (answer: Lookup) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      shared.readers -= 1;
      resolve(answer);
    };
    function abort() {
      finish({ doc: null, base: null, failed: true });
      if (shared.readers === 0) {
        if (pending.get(url) === shared) pending.delete(url);
        shared.controller.abort();
      }
    }
    signal?.addEventListener('abort', abort, { once: true });
    void shared.promise.then(finish);
  });
}

async function loadFullText(url: string, signal: AbortSignal, wants: { source: boolean }): Promise<Lookup> {
  try {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(url, { signal: AbortSignal.any([signal, timeout]) });
    if (!response.ok) return { doc: null, base: null, failed: true };
    const answer = await response.json() as FullTextAnswer;
    signal.throwIfAborted();
    const doc = parseFullTextAnswer(answer);
    const base = doc ? passageBase(answer) : null;
    // A provider outage is asked about again next time.
    if (answer.unavailable) return { doc, base, failed: !doc };
    recent.set(url, { doc, base: wants.source ? base : undefined, length: doc ? answer.document!.length : 0 });
    return { doc, base, failed: false };
  } catch {
    return { doc: null, base: null, failed: true };
  }
}

function passageBase({ format, source, url, fullTextId, license, document }: FullTextAnswer): PassageBase | null {
  if (!format || !source || !url || !document) return null;
  return { format, source, url, ...(fullTextId ? { fullTextId } : {}), ...(license ? { license } : {}), document };
}
