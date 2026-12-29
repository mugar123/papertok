import type { Paper } from '../models/paper.ts';
export interface PaperFigure { url: string; caption: string }
import { createSessionCache } from '../utils/session-cache.ts';
import { trustedWorkerUrl } from './worker-api-client.ts';

/**
 * Figures for a paper, used as the backdrop behind the feed card.
 *
 * The worker does the extraction; this only asks for the list and remembers it.
 * The images themselves are loaded by the browser straight from ar5iv through a
 * plain <img>, which needs no CORS grant and keeps the bytes off the worker.
 *
 * A paper with no figures is the normal case for a lot of the corpus, so the
 * cache stores empty results too — otherwise every scroll past the same card
 * would retry a conversion that is never going to exist.
 */

const figureCache = createSessionCache<PaperFigure[]>({ maxEntries: 256 });
/** In-flight requests, so a double mount does not fetch the same paper twice
 *  and then race to cache each other's result. */
const pendingRequests = new Map<string, Promise<PaperFigure[]>>();
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The two identifier shapes arXiv has issued, mirroring `isArxivFigureId` in
 * `worker/paper-figures.ts`. They have to move together: a client filter that
 * is narrower than the Worker's silently withholds papers the Worker would
 * happily serve, which is how the back catalogue stayed invisible even though
 * ar5iv exists precisely to render it. `paper-figure-service.test.ts` pins the
 * two against each other so they cannot diverge in silence.
 */
const MODERN_ARXIV_ID = /^\d{4}\.\d{4,5}$/;
const LEGACY_ARXIV_ID = /^[a-z]+(?:-[a-z]+)?(?:\.[A-Za-z]+(?:-[A-Za-z]+)?)?\/\d{7}$/;

export function normalizeArxivFigureId(paper: Partial<Paper> | null | undefined) {
  const raw = String(paper?.arxivId || '')
    .replace(/^arxiv:/i, '')
    .replace(/v\d+$/i, '')
    .trim();
  return MODERN_ARXIV_ID.test(raw) || LEGACY_ARXIV_ID.test(raw) ? raw : '';
}

async function requestFigures(url: string, arxivId: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Figures unavailable: ${response.status}`);
    const payload = await response.json() as { figures?: PaperFigure[] };
    const figures = Array.isArray(payload?.figures)
      ? payload.figures.filter(figure => typeof figure?.url === 'string')
      : [];
    // Only a real answer is remembered. Caching a failure here once meant an
    // aborted duplicate request could permanently blank a paper's figures.
    figureCache.set(arxivId, figures);
    return figures;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
    pendingRequests.delete(arxivId);
  }
}

/**
 * What the cache already holds for this paper, or `null` if it holds nothing.
 *
 * `getPaperFigures` is the door that may have to go and ask; this one only
 * looks. The distinction matters on arrival: a card coming back into view
 * usually has its figures cached with the bytes still in the browser, and
 * making it wait for a promise — behind a settle timer, at that — put the
 * clippings on screen 53ms AFTER the page had finished arriving, so they
 * played their entrance over something that had already stopped moving.
 *
 * `null` and `[]` are different answers: `[]` is a paper the Worker has
 * already told us has no figures, and must not trigger another look.
 */
export function peekPaperFigures(paper: Partial<Paper> | null | undefined) {
  const arxivId = normalizeArxivFigureId(paper);
  if (!arxivId) return null;
  return figureCache.get(arxivId) ?? null;
}

export async function getPaperFigures(paper: Partial<Paper> | null | undefined) {
  const arxivId = normalizeArxivFigureId(paper);
  if (!arxivId) return [];
  const cached = figureCache.get(arxivId);
  if (cached !== undefined) return cached;
  if (pendingRequests.has(arxivId)) return pendingRequests.get(arxivId)!;

  const apiBase = (import.meta as ImportMeta & { env: { VITE_PAPER_API_BASE_URL?: string } }).env.VITE_PAPER_API_BASE_URL?.replace(/\/$/, '');
  if (!apiBase) return [];
  const url = trustedWorkerUrl(`${apiBase}/resources/figures?arxiv_id=${encodeURIComponent(arxivId)}`);
  if (!url) return [];

  const request = requestFigures(url, arxivId);
  pendingRequests.set(arxivId, request);
  return request;
}
