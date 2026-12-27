/** A figure may only be recovered from the exact version that supplied its HTML. */
export function sourcePdfUrl(sourceUrl: string) {
  try {
    const source = new URL(sourceUrl);
    if (source.protocol !== 'https:' || source.username || source.password || source.port || source.search || source.hash
      || !['arxiv.org', 'ar5iv.labs.arxiv.org', 'ar5iv.org'].includes(source.hostname)) return '';
    const id = source.pathname.match(/^\/html\/(\d{4}\.\d{4,5}v[1-9]\d*|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}v[1-9]\d*)$/)?.[1];
    return id ? `https://arxiv.org/pdf/${id}` : '';
  } catch {
    return '';
  }
}

export class FigurePdfError extends Error {}

const MAX_PDF_BYTES = 16 * 1024 * 1024;

/** The download is bounded even when the server omits or understates its length. */
export async function readFigurePdf(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  if (response.status === 413) throw new FigurePdfError('This PDF is too large to preview here.');
  if (!response.ok) throw new FigurePdfError('The PDF could not be downloaded.');
  if (!/^application\/pdf(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new FigurePdfError('The source did not return a PDF.');
  }
  if (Number(response.headers.get('content-length')) > MAX_PDF_BYTES) {
    await response.body?.cancel();
    throw new FigurePdfError('This PDF is too large to preview here.');
  }
  if (!response.body) throw new FigurePdfError('The PDF is empty.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_PDF_BYTES) throw new FigurePdfError('This PDF is too large to preview here.');
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') throw new FigurePdfError('The source did not return a PDF.');
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

type CaptionDocument = {
  numPages: number;
  getPage(number: number): Promise<{
    getTextContent(): Promise<{ items: Array<{ str: string } | { type: string }> }>;
    cleanup(): void;
  }>;
};

const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Stands in a caption where the text source has a formula: the PDF prints the formula's own symbols there. */
export const FORMULA_GAP = '\uFFFC';
// The letters and digits one formula may add to a page's text.
const FORMULA_SPAN = 60;

/**
 * Whether the page prints this figure's label and then its caption: the text
 * between formulas in order, each formula allowed its own symbols. `null` when
 * the page could as well be captioning another figure, so no page can be named.
 */
function captioned(page: string, tags: string[], runs: string[], span: number): boolean | null {
  let printed = false;
  for (const tag of tags) {
    for (let at = page.indexOf(tag); at >= 0; at = page.indexOf(tag, at + 1)) {
      let end = at + tag.length;
      let gaps = 0;
      const whole = runs.every((run, index) => {
        if (index > 0) gaps += 1;
        if (!run) return true;
        const reach = end + gaps * span;
        const found = gaps ? page.slice(end, reach + run.length).indexOf(run) + end : page.startsWith(run, end) ? end : -1;
        if (found < end) return false;
        end = found + run.length;
        gaps = 0;
        return true;
      });
      if (!whole) continue;
      // "Figure 1" before a formula that opens with a digit reads the same as "Figure 12".
      if (!runs[0] && /\d/.test(page[at + tag.length] ?? '')) return null;
      printed = true;
    }
  }
  return printed;
}

export function figurePageQuery(caption: string, label: string) {
  const figure = label.trim().match(/^(?:figure|fig\.?)\s*(\d+[a-z]?)$/i)?.[1].toLowerCase();
  if (!figure || (caption.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) < 5) return null;
  const runs = caption.split(FORMULA_GAP).map(normalized);
  return runs.join('').length < 24 ? null : { figure, runs };
}

/** All pages must be checked: a partial search cannot establish a unique caption. */
export async function findFigurePage(doc: CaptionDocument, caption: string, label: string, signal: AbortSignal, pages = new Map<number, string>()): Promise<number | null> {
  const query = figurePageQuery(caption, label);
  if (!query || doc.numPages < 1 || doc.numPages > 100) return null;
  const { figure, runs } = query;
  // Words that all stand alone between formulas ("for", "and", "at") are found on any page,
  // so such a caption must be printed with nothing between them.
  const span = runs.some(run => run.length >= 12) ? FORMULA_SPAN : 0;
  // A journal's PDF prints "Fig. 1" or "FIG. 1" where arXiv's text says "Figure 1".
  const tags = [`figure${figure}`, `fig${figure}`];
  let found: number | null = null;
  for (let number = 1; number <= doc.numPages; number += 1) {
    signal.throwIfAborted();
    let text = pages.get(number);
    if (text === undefined) {
      const page = await doc.getPage(number);
      try {
        const content = await page.getTextContent();
        signal.throwIfAborted();
        const raw = content.items.map(item => ('str' in item ? item.str : '')).join(' ');
        if (raw.length > 200_000) return null;
        text = normalized(raw);
        pages.set(number, text);
      } finally {
        page.cleanup();
      }
    }
    const printed = captioned(text, tags, runs, span);
    if (printed === null || (printed && found !== null)) return null;
    if (printed) found = number;
  }
  return found;
}
