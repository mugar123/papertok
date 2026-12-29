import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist';
import { GlobalWorkerOptions, PDFWorker, getDocument } from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { FigurePdfError, findFigurePage, readFigurePdf } from '../../utils/figure-pdf-page.ts';
import { figureCrop } from '../../utils/figure-crop.ts';
import { isBuildAsset } from '../../utils/full-text.ts';
import { isDesktop } from '../../services/desktop.ts';
import { ArticleSourceContext } from './article-places.ts';
import { figurePdfSource } from './figure-pdf-source.ts';
import { FIGURE_MARGIN, useNearFigure } from './use-near-figure.ts';
import { drawingDocument } from './pdf-drawing-document.ts';
import './figure-pdf-page.css';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const PREVIEW_MS = 20_000;
const WORKER_IDLE_MS = 3_000;

// Figures of one article render one at a time, so a later one can reuse the first
// scan's page text and only one local file is in memory. The first in a queue is the one rendering.
const queues = new WeakMap<object, { start: () => void }[]>();
const standaloneQueue = {};

function joinQueue(owner: object) {
  const queue = queues.get(owner) ?? [];
  queues.set(owner, queue);
  const turn = { start: () => {} };
  queue.push(turn);
  return {
    /** Null when it is this figure's turn already, so it can start without waiting a task. */
    ready: queue[0] === turn ? null : new Promise<void>(resolve => { turn.start = resolve; }),
    leave() {
      const index = queue.indexOf(turn);
      if (index < 0) return;
      queue.splice(index, 1);
      turn.start();
      if (index === 0) queue[0]?.start();
    },
  };
}

type FigureWorker = { worker: PDFWorker; borrows: number; idle?: number };
let shared: FigureWorker | undefined;

/** The PDF.js worker all figures share. Without one, PDF.js starts and ends a worker per document. */
function borrowFigureWorker() {
  const entry: FigureWorker = shared ?? { worker: new PDFWorker(), borrows: 0 };
  // Later figures get another worker. This one ends when its last borrower returns it.
  const retire = () => { if (shared === entry) shared = undefined; };
  if (!shared) {
    shared = entry;
    void entry.worker.promise.catch(retire);
  }
  window.clearTimeout(entry.idle);
  entry.borrows += 1;
  return {
    worker: entry.worker,
    /** Closes `task` and returns the worker, which is not lent again if `tainted`. */
    async release(task: PDFDocumentLoadingTask | null, tainted: boolean) {
      if (tainted) retire();
      // PDF.js closes a document once its worker answers, and a stuck worker never does.
      let limit: number | undefined;
      const stuck = new Promise<void>(resolve => {
        limit = window.setTimeout(() => { retire(); resolve(); }, WORKER_IDLE_MS);
      });
      await Promise.race([task?.destroy().catch(() => undefined), stuck]);
      window.clearTimeout(limit);
      entry.borrows -= 1;
      if (entry.borrows > 0) return;
      if (shared !== entry) entry.worker.destroy();
      else entry.idle = window.setTimeout(() => { retire(); entry.worker.destroy(); }, WORKER_IDLE_MS);
    },
  };
}

type Props = {
  sourceUrl: string; caption: string; label: string; width?: number; height?: number; localAsset?: boolean; automatic?: boolean; onRecovered?: (page: number, url: string) => void;
  /** The caption with each formula marked as a gap, to find it in a PDF that prints the formulas. */
  searchCaption?: string;
};

export default function FigurePdfPage(props: Props) {
  return <Page key={`${props.sourceUrl}\n${props.label}\n${props.caption}`} {...props} />;
}

function Page({ sourceUrl, caption, searchCaption = caption, label, width, height, localAsset = false, automatic = false, onRecovered }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const article = useContext(ArticleSourceContext);
  const { frame, near } = useNearFigure(localAsset || automatic);
  const [result, setResult] = useState<{ page: number; cropped: boolean } | { error: string } | null>(null);
  const [pictured, setPictured] = useState<typeof result>(null);
  const recovered = useEffectEvent((page: number, url: string) => onRecovered?.(page, url));

  useEffect(() => {
    if (!near) return;
    let active = true;
    let loading: PDFDocumentLoadingTask | null = null;
    let drawing: RenderTask | null = null;
    let aside: HTMLCanvasElement | null = null;
    let borrowed: ReturnType<typeof borrowFigureWorker> | null = null;
    let turn: ReturnType<typeof joinQueue> | null = null;
    const controller = new AbortController();
    const destroy = (tainted = false) => {
      const render = drawing;
      const task = loading;
      const lent = borrowed;
      drawing = null;
      loading = null;
      borrowed = null;
      render?.cancel();
      void lent?.release(task, tainted);
      if (aside) { aside.width = 0; aside.height = 0; aside = null; }
      turn?.leave();
    };
    const expire = () => {
      controller.abort(new DOMException('PDF preview timed out.', 'TimeoutError'));
      destroy(true);
      if (active) {
        active = false;
        setResult({ error: 'The PDF preview took too long to load.' });
      }
    };
    const start = performance.now();
    let timeout = window.setTimeout(expire, PREVIEW_MS);
    const load = async () => {
      let failed = false;
      try {
        const { signal } = controller;
        if (localAsset && !isBuildAsset(sourceUrl)) throw new FigurePdfError('The local figure file is unavailable.');
        const source = localAsset ? null : await figurePdfSource(article, sourceUrl, signal);
        signal.throwIfAborted();
        turn = joinQueue(article ?? standaloneQueue);
        if (turn.ready) {
          // Count the shared download and this figure's own work, but not another figure's render.
          window.clearTimeout(timeout);
          const remaining = PREVIEW_MS - (performance.now() - start);
          await turn.ready;
          signal.throwIfAborted();
          timeout = window.setTimeout(expire, Math.max(0, remaining));
        }
        const data = source?.copyBytes() ?? await readFigurePdf(await fetch(sourceUrl, {
          signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        }), signal);
        controller.signal.throwIfAborted();
        const fonts = drawingDocument();
        borrowed = borrowFigureWorker();
        loading = getDocument({ data, worker: borrowed.worker, isEvalSupported: false, enableXfa: false, ownerDocument: fonts } as Parameters<typeof getDocument>[0] & { isEvalSupported: boolean });
        const doc = await loading.promise;
        const number = localAsset ? (doc.numPages === 1 ? 1 : null) : await findFigurePage(doc, searchCaption, label, controller.signal, source?.pages);
        controller.signal.throwIfAborted();
        if (number === null) throw new FigurePdfError(localAsset ? 'This figure file has more than one page.' : 'We couldn’t identify the PDF page.');
        const page = await doc.getPage(number);
        controller.signal.throwIfAborted();
        const node = canvas.current;
        if (!active || !node) return;
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(1_600 / base.width, Math.sqrt(4_000_000 / (base.width * base.height)));
        if (!Number.isFinite(scale) || scale <= 0) throw new FigurePdfError('The PDF page has invalid dimensions.');
        const viewport = page.getViewport({ scale });
        // Drawn where the fonts are (pdf-drawing-document.ts), then copied onto the canvas shown.
        if (automatic || fonts !== node.ownerDocument) aside = fonts.createElement('canvas');
        const raster = aside ?? node;
        raster.width = Math.floor(viewport.width);
        raster.height = Math.floor(viewport.height);
        drawing = page.render({ canvas: raster, viewport });
        await drawing.promise;
        controller.signal.throwIfAborted();
        const crop = automatic ? figureCrop(raster, (await page.getTextContent()).items, viewport, label, searchCaption, number) : null;
        controller.signal.throwIfAborted();
        if (raster !== node) {
          node.width = crop?.width ?? raster.width;
          node.height = crop?.height ?? raster.height;
          const context = node.getContext('2d');
          if (!context) throw new FigurePdfError('The PDF page could not be displayed.');
          if (crop) context.drawImage(raster, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
          else context.drawImage(raster, 0, 0);
        }
        if (active) { setResult({ page: number, cropped: !!crop }); recovered(number, source?.url ?? sourceUrl); }
      } catch (error) {
        // A PDF that was read but cannot be used is no fault of the worker.
        failed = active && !(error instanceof FigurePdfError);
        if (active) setResult({ error: error instanceof FigurePdfError ? error.message : 'The PDF page could not be displayed.' });
      } finally {
        window.clearTimeout(timeout);
        destroy(failed);
      }
    };
    void load();
    const node = canvas.current;
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
      destroy();
      if (node) { node.width = 0; node.height = 0; }
    };
  }, [article, sourceUrl, searchCaption, label, localAsset, near, automatic]);

  // Chromium can discard a PNG's decoded pixels. A canvas holds them for the whole article.
  useEffect(() => {
    const node = canvas.current;
    const image = picture.current;
    const root = node?.closest('.ft-scroll');
    if (!node || !image || !root || !result || !('page' in result) || typeof IntersectionObserver === 'undefined') return;
    let active = true;
    let url: string | undefined;
    const release = () => {
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    const observer = new IntersectionObserver(entries => {
      if (!active || entries.at(-1)?.isIntersecting) return;
      observer.disconnect();
      node.toBlob(blob => {
        if (!active || !blob) return;
        url = URL.createObjectURL(blob);
        image.onload = () => setPictured(result);
        image.onerror = release;
        image.src = url;
      });
    }, { root, rootMargin: FIGURE_MARGIN });
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
      release();
    };
  }, [result]);
  const showImage = result !== null && pictured === result;
  useLayoutEffect(() => {
    const node = canvas.current;
    if (showImage && node) node.width = node.height = 0;
  }, [showImage]);

  const page = result && 'page' in result ? result.page : null;
  const cropped = result && 'cropped' in result && result.cropped;
  const name = localAsset ? `${label}: ${caption}` : cropped ? `${label} from PDF page ${page}: ${caption}` : `Original PDF page ${page ?? ''} containing ${label}: ${caption}`;
  const aspectRatio = localAsset && width !== undefined && height !== undefined && width > 0 && height > 0
    ? `${width} / ${height}` : undefined;
  return (
    <div ref={frame} className="ft-pdf-figure" lang="en" aria-busy={!result}>
      <div className={`ft-pdf-figure-preview${aspectRatio ? ' ft-pdf-figure-reserved' : ''}`} style={aspectRatio ? { aspectRatio } : undefined}>
        <p role="status" className={page ? 'visually-hidden' : undefined}>{result === null ? localAsset ? 'Loading figure…' : 'Looking for the page in the PDF…'
          : 'error' in result ? result.error : localAsset ? '' : `Original PDF, page ${result.page}.`}</p>
        <canvas ref={canvas} hidden={page === null || showImage} role="img" aria-label={name} />
        {isDesktop() && <img ref={picture} hidden={!showImage} alt={name} decoding="async" />}
      </div>
    </div>
  );
}
