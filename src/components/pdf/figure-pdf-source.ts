import { invoke, isDesktop } from '../../services/desktop.ts';
import { FigurePdfError, readFigurePdf, sourcePdfUrl } from '../../utils/figure-pdf-page.ts';

type Source = { url: string; copyBytes: () => Uint8Array; pages: Map<number, string> };
type Download = { controller: AbortController; result: Promise<Source>; readers: number; ready: boolean };
const downloads = new WeakMap<object, Download>();

export function canCheckSubmission(sourceUrl: string) {
  return isDesktop() && !!sourcePdfUrl(`${sourceUrl}v1`);
}

async function download(sourceUrl: string, signal: AbortSignal): Promise<Source> {
  let url = sourcePdfUrl(sourceUrl);
  if (!url && canCheckSubmission(sourceUrl) && await invoke<boolean>('reader_single_submission', { sourceUrl })) {
    url = sourcePdfUrl(`${sourceUrl}v1`);
  }
  signal.throwIfAborted();
  if (!url) throw new FigurePdfError('The exact PDF version could not be identified.');
  const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
  const bytes = await readFigurePdf(response, signal);
  // PDF.js transfers the buffer to its worker.
  return { url, copyBytes: () => bytes.slice(), pages: new Map() };
}

/** All missing figures of one article share the download and the searchable page text. */
export async function figurePdfSource(article: object | undefined, sourceUrl: string, signal: AbortSignal) {
  if (!article) return download(sourceUrl, signal);
  let entry = downloads.get(article);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, result: download(sourceUrl, controller.signal), readers: 0, ready: false };
    downloads.set(article, entry);
  }
  entry.readers++;
  const release = () => {
    if (--entry.readers === 0 && !entry.ready) {
      downloads.delete(article);
      entry.controller.abort();
    }
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const result = await entry.result;
    signal.throwIfAborted();
    entry.ready = true;
    return result;
  } finally {
    signal.removeEventListener('abort', release);
    if (!signal.aborted) release();
  }
}
