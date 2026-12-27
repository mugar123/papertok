import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist';
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.min.mjs';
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

// Nearby figures share the download immediately. Open one PDF.js worker at
// a time per article so later figures can reuse the first scan's page text.
const rendering = new WeakMap<object, Promise<void>>();
const PREVIEW_MS = 20_000;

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
    const controller = new AbortController();
    const destroy = () => {
      const render = drawing;
      const task = loading;
      drawing = null;
      loading = null;
      render?.cancel();
      if (task) void task.destroy().catch(() => undefined);
      if (aside) { aside.width = 0; aside.height = 0; aside = null; }
    };
    const expire = () => {
      controller.abort(new DOMException('PDF preview timed out.', 'TimeoutError'));
      destroy();
    };
    const start = performance.now();
    let timeout = window.setTimeout(expire, PREVIEW_MS);
    const previous = !localAsset && article ? rendering.get(article) : undefined;
    const load = async () => {
      try {
        const { signal } = controller;
        if (localAsset && !isBuildAsset(sourceUrl)) throw new FigurePdfError('The local figure file is unavailable.');
        const source = localAsset ? null : await figurePdfSource(article, sourceUrl, signal);
        if (previous) {
          // Count the shared download and this figure's own work, but not another figure's render.
          window.clearTimeout(timeout);
          const remaining = PREVIEW_MS - (performance.now() - start);
          await previous;
          if (!signal.aborted) timeout = window.setTimeout(expire, Math.max(0, remaining));
        }
        signal.throwIfAborted();
        const data = source?.copyBytes() ?? await readFigurePdf(await fetch(sourceUrl, {
          signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        }), signal);
        controller.signal.throwIfAborted();
        const fonts = drawingDocument();
        loading = getDocument({ data, isEvalSupported: false, enableXfa: false, ownerDocument: fonts } as Parameters<typeof getDocument>[0] & { isEvalSupported: boolean });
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
        if (active) setResult({ error: controller.signal.aborted
          ? 'The PDF preview took too long to load.'
          : error instanceof FigurePdfError ? error.message : 'The PDF page could not be displayed.' });
      } finally {
        window.clearTimeout(timeout);
        destroy();
      }
    };
    const pending = load();
    if (article && !localAsset) rendering.set(article, pending);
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
