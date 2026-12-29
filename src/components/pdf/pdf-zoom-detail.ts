import type { PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist';
import type { PdfZoom } from '../../hooks/use-pdf-zoom.ts';
import { pageDetail } from './pdf-page-budget.ts';
import type { createPdfRenderQueue, PdfRenderTicket } from './pdf-render-queue.ts';

export type DetailSource = { page: PDFPageProxy; viewport: PageViewport; node: HTMLElement; bitmap: HTMLCanvasElement };

export function freeCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

/** One turn in the page queue draws the visible crops in sequence, after whole pages and text. */
export function watchPdfDetail(root: HTMLElement, zoom: PdfZoom, fonts: Document, queue: ReturnType<typeof createPdfRenderQueue>, sources: () => Iterable<DetailSource>) {
  let timer = 0;
  let ticket: PdfRenderTicket | null = null;
  let task: RenderTask | null = null;
  const canvases = new Set<HTMLCanvasElement>();

  const clear = () => {
    window.clearTimeout(timer);
    task?.cancel();
    task = null;
    ticket?.cancel();
    ticket = null;
    for (const canvas of canvases) {
      canvas.remove();
      freeCanvas(canvas);
    }
    canvases.clear();
  };
  const draw = async (permit: PdfRenderTicket) => {
    const view = root.getBoundingClientRect();
    for (const { page, viewport, node, bitmap } of sources()) {
      const crop = pageDetail(view, node.getBoundingClientRect(), viewport, bitmap.width, window.devicePixelRatio);
      if (!crop) continue;
      const canvas = fonts.createElement('canvas');
      canvases.add(canvas);
      canvas.className = 'pdf-page-detail';
      canvas.width = crop.pixelsWide;
      canvas.height = crop.pixelsHigh;
      canvas.style.left = `${crop.left}px`;
      canvas.style.top = `${crop.top}px`;
      canvas.style.width = `${crop.width}px`;
      canvas.style.height = `${crop.height}px`;
      try {
        task = page.render({ canvas, viewport, transform: crop.transform });
        task.onContinue = (resume: () => void) => permit.yield(resume);
        await task.promise;
        if (permit !== ticket) return;
        bitmap.after(canvas);
      } catch {
        if (permit !== ticket) return;
        // The whole page remains usable if PDF.js cannot draw the crop.
        freeCanvas(canvas);
        canvases.delete(canvas);
      }
      task = null;
    }
    permit.finish();
    ticket = null;
  };
  const refresh = () => {
    clear();
    if (document.hidden || zoom.factor() !== zoom.settled()) return;
    timer = window.setTimeout(() => {
      if (root.closest('[hidden], [inert]')) return;
      ticket = queue.request(() => Number.MAX_VALUE, permit => { void draw(permit); });
    }, 120);
  };
  // The Editor keeps inactive tabs at their visible size, so a resize cannot signal a tab switch.
  const visibility = new MutationObserver(refresh);
  for (let node = root.parentElement; node; node = node.parentElement) {
    visibility.observe(node, { attributeFilter: ['hidden', 'inert'] });
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
  return {
    clear,
    refresh,
    dispose() {
      visibility.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      clear();
    },
  };
}
