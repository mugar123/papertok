import type { PDFPageProxy } from 'pdfjs-dist';
import type { EditorPdfBeginInput, EditorPdfPageInput, EditorReconstruction, EditorScope } from '../../models/latex-editor.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { freeCanvas } from '../pdf/pdf-zoom-detail.ts';

/** Structural subset of PDF.js `PDFPageProxy` used during reconstruction. */
export interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: readonly unknown[] }>;
  render?: PDFPageProxy['render'];
  cleanup?: () => void;
}

/** Structural subset of PDF.js `PDFDocumentProxy` used during reconstruction. */
export interface PdfDocumentLike {
  readonly numPages: number;
  getData(): Promise<Uint8Array>;
  getPage(pageNumber: number): Promise<PdfPageLike>;
}

/** Target raster scale (~198 DPI at standard 72 pt/in), bounded by MAX_RENDER_SIDE. */
const TARGET_SCALE = 2.75;
const MAX_RENDER_SIDE = 2048;

export interface PdfReconstructionProgress {
  phase: 'loading' | 'rendering' | 'finalizing';
  currentPage: number;
  totalPages: number;
}

export interface PdfTextSpan {
  str: string;
  transform: readonly number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

interface PositionedSpan {
  x: number;
  right: number;
  y: number;
  h: number;
  str: string;
}

function joinSpans(group: PositionedSpan[]): string | null {
  if (group.length === 0) return null;
  const sorted = [...group].sort((a, b) => a.x - b.x);
  let text = '';
  let prevRight = sorted[0].x;
  for (const span of sorted) {
    const gap = span.x - prevRight;
    if (text && gap > Math.max(span.h * 0.2, 1.5) && !text.endsWith(' ') && !span.str.startsWith(' ')) {
      text += ' ';
    }
    text += span.str;
    prevRight = Math.max(prevRight, span.right);
  }
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned || null;
}

/**
 * Organizes raw PDF.js text items into reading-order lines. Detects two-column gutters across the
 * whole page (including standard 12–24 pt IEEE/ACM/LaTeX column separations) so left-column lines
 * precede right-column lines while full-width headers/abstracts/captions stay in vertical order.
 * Vertical rotated margin text (such as arXiv side stamps) is separated so it does not cut across
 * horizontal columns, and appended at the end of the page.
 */
export function extractPdfPageText(items: readonly unknown[], pageWidth: number): string {
  const spans: PositionedSpan[] = [];
  const verticalSpans: PositionedSpan[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || !('str' in raw) || !('transform' in raw)) continue;
    const item = raw as PdfTextSpan;
    const str = typeof item.str === 'string' ? item.str : '';
    if (!str) continue;
    const transform = item.transform;
    if (!Array.isArray(transform) || transform.length < 6) continue;
    const a = Number(transform[0]) || 0;
    const b = Number(transform[1]) || 0;
    const x = Number(transform[4]) || 0;
    const y = Number(transform[5]) || 0;
    const h = Math.abs(Number(item.height) || Number(transform[3]) || a || b || 10);
    const w = Math.max(0, Number(item.width) || 0);
    if (Math.abs(b) > Math.abs(a)) {
      verticalSpans.push({ x, right: x + w, y, h, str });
    } else {
      spans.push({ x, right: x + w, y, h, str });
    }
  }
  const verticalText = verticalSpans
    .map(s => s.str.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (spans.length === 0) return verticalText;
  const appendVertical = (body: string) => (verticalText ? (body ? `${body}\n${verticalText}` : verticalText) : body);

  // Sort top-to-bottom (PDF y increases upward), then left-to-right.
  spans.sort((a, b) => (Math.abs(b.y - a.y) > Math.max(a.h, b.h) * 0.45 ? b.y - a.y : a.x - b.x));

  // Group spans on the same visual baseline into raw horizontal rows.
  const rows: PositionedSpan[][] = [];
  let current: PositionedSpan[] = [];
  for (const span of spans) {
    if (current.length === 0) {
      current.push(span);
      continue;
    }
    const prev = current[current.length - 1];
    if (Math.abs(span.y - prev.y) <= Math.max(prev.h, span.h) * 0.45) {
      current.push(span);
    } else {
      current.sort((a, b) => a.x - b.x);
      rows.push(current);
      current = [span];
    }
  }
  if (current.length > 0) {
    current.sort((a, b) => a.x - b.x);
    rows.push(current);
  }

  const singleColumn = () => appendVertical(rows
    .map(joinSpans)
    .filter((line): line is string => line !== null)
    .join('\n'));

  if (pageWidth <= 0 || rows.length < 3) {
    return singleColumn();
  }

  // Split each row into contiguous horizontal segments at gaps wider than ordinary word spaces.
  interface RowSegment {
    a: number;
    b: number;
    y: number;
    spans: PositionedSpan[];
  }
  const rowSegments: RowSegment[][] = rows.map(row => {
    const rowH = Math.max(...row.map(s => s.h), 8);
    const gapMin = Math.max(8, rowH * 0.8);
    const segments: RowSegment[] = [];
    let cur: PositionedSpan[] = [];
    let right = -Infinity;
    const flush = () => {
      if (cur.length > 0) {
        segments.push({ a: cur[0].x, b: right, y: cur[0].y, spans: cur });
      }
    };
    for (const sp of row) {
      if (!sp.str.trim()) continue;
      if (cur.length > 0 && sp.x - right >= gapMin) {
        flush();
        cur = [];
        right = -Infinity;
      }
      cur.push(sp);
      right = Math.max(right, sp.right);
    }
    flush();
    return segments;
  });

  // Whole-page gutter projection: sweep the center band [0.40W, 0.60W] over broad segments
  // (>25% of page width) without requiring shared baselines between left and right columns.
  // Pick the midpoint of the widest contiguous minimum-crossings interval so ragged-right
  // left columns or asymmetric margins never pull the split onto a column edge.
  const allSegments = rowSegments.flat();
  const broad = allSegments.filter(s => s.b - s.a > pageWidth * 0.25);
  const scanStart = Math.floor(pageWidth * 0.4);
  const scanEnd = Math.ceil(pageWidth * 0.6);
  let minCross = Infinity;
  const counts: { x: number; cross: number }[] = [];
  for (let x = scanStart; x <= scanEnd; x += 1) {
    let cross = 0;
    for (const seg of broad) {
      if (seg.a < x && seg.b > x) cross++;
    }
    counts.push({ x, cross });
    if (cross < minCross) minCross = cross;
  }

  let bestStart = pageWidth / 2;
  let bestEnd = pageWidth / 2;
  let bestWidth = -1;
  let runStart: number | null = null;
  let runEnd = 0;
  const commitRun = () => {
    if (runStart === null) return;
    const width = runEnd - runStart;
    const mid = (runStart + runEnd) / 2;
    const bestMid = (bestStart + bestEnd) / 2;
    if (
      width > bestWidth
      || (width === bestWidth && Math.abs(mid - pageWidth / 2) < Math.abs(bestMid - pageWidth / 2))
    ) {
      bestStart = runStart;
      bestEnd = runEnd;
      bestWidth = width;
    }
    runStart = null;
  };
  for (const point of counts) {
    if (point.cross === minCross) {
      if (runStart === null) runStart = point.x;
      runEnd = point.x;
    } else {
      commitRun();
    }
  }
  commitRun();
  const gutterX = (bestStart + bestEnd) / 2;

  const broadLeft = broad.filter(s => s.b <= gutterX);
  const broadRight = broad.filter(s => s.a >= gutterX);
  if (broadLeft.length < 4 || broadRight.length < 4) {
    return singleColumn();
  }
  // Confirm both columns occupy overlapping vertical regions, and avoid transposing a small
  // two-column table embedded inside a full-width single-column prose page.
  const leftMinY = Math.min(...broadLeft.map(s => s.y));
  const leftMaxY = Math.max(...broadLeft.map(s => s.y));
  const rightMinY = Math.min(...broadRight.map(s => s.y));
  const rightMaxY = Math.max(...broadRight.map(s => s.y));
  const verticalOverlap = Math.min(leftMaxY, rightMaxY) >= Math.max(leftMinY, rightMinY) - 20;
  const dominatedBySingleColumn = minCross > (broadLeft.length + broadRight.length) * 2
    && Math.min(broadLeft.length, broadRight.length) < 6;
  if (!verticalOverlap || dominatedBySingleColumn) {
    return singleColumn();
  }

  // Emit columns in reading order, flushing pending left+right columns whenever a genuine
  // full-width band (title, abstract, spanning figure/table/caption) crosses the gutter.
  const rightStarts = broadRight.map(s => s.a).sort((a, b) => a - b);
  const rightColX = rightStarts[Math.floor(rightStarts.length / 2)];
  const spanMargin = pageWidth * 0.05;
  const out: string[] = [];
  let leftBuf: string[] = [];
  let rightBuf: string[] = [];
  const flushCols = () => {
    out.push(...leftBuf, ...rightBuf);
    leftBuf = [];
    rightBuf = [];
  };

  for (let idx = 0; idx < rows.length; idx++) {
    const segments = rowSegments[idx];
    if (segments.length === 0) continue;
    const rowH = Math.max(...rows[idx].map(s => s.h), 8);
    const tightSplit = Math.max(5.5, rowH * 0.55);
    const marginSplit = Math.max(4, rowH * 0.4);

    // Split any segment that straddles gutterX across a tight column gap or right at the
    // right column's left margin (e.g. overhanging URLs or dense references).
    const refined: RowSegment[] = [];
    for (const seg of segments) {
      if (seg.a < gutterX && seg.b > gutterX && seg.spans.length >= 2) {
        let splitAt = -1;
        let bestGap = 0;
        let leftMax = seg.spans[0].right;
        for (let i = 0; i + 1 < seg.spans.length; i++) {
          leftMax = Math.max(leftMax, seg.spans[i].right);
          const rightStart = seg.spans[i + 1].x;
          const gap = rightStart - leftMax;
          const atGutter = leftMax <= gutterX + 3 && rightStart >= gutterX - 3 && gap >= tightSplit;
          const atRightMargin = Math.abs(rightStart - rightColX) <= 3 && gap >= marginSplit;
          if ((atGutter || atRightMargin) && gap > bestGap) {
            bestGap = gap;
            splitAt = i + 1;
          }
        }
        if (splitAt > 0) {
          const leftSpans = seg.spans.slice(0, splitAt);
          const rightSpans = seg.spans.slice(splitAt);
          refined.push({
            a: leftSpans[0].x,
            b: Math.max(...leftSpans.map(s => s.right)),
            y: leftSpans[0].y,
            spans: leftSpans,
          });
          refined.push({
            a: rightSpans[0].x,
            b: Math.max(...rightSpans.map(s => s.right)),
            y: rightSpans[0].y,
            spans: rightSpans,
          });
          continue;
        }
      }
      refined.push(seg);
    }

    // Only a segment extending meaningfully into both columns acts as a full-width band break;
    // a single-column line that slightly overhangs gutterX stays in its own column.
    const isFullWidth = refined.some(s => s.a < gutterX - spanMargin && s.b > gutterX + spanMargin);
    if (isFullWidth) {
      flushCols();
      const line = joinSpans(refined.flatMap(s => s.spans));
      if (line) out.push(line);
      continue;
    }

    const leftSpans: PositionedSpan[] = [];
    const rightSpans: PositionedSpan[] = [];
    for (const seg of refined) {
      if (seg.b <= gutterX + spanMargin && seg.a < gutterX) {
        leftSpans.push(...seg.spans);
      } else {
        rightSpans.push(...seg.spans);
      }
    }
    const leftLine = joinSpans(leftSpans);
    const rightLine = joinSpans(rightSpans);
    if (leftLine) leftBuf.push(leftLine);
    if (rightLine) rightBuf.push(rightLine);
  }
  flushCols();
  return appendVertical(out.join('\n'));
}

export function renderScaleForPage(width: number, height: number): number {
  const longest = Math.max(width, height, 1);
  return Math.min(TARGET_SCALE, MAX_RENDER_SIDE / longest);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const view = bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    : new Uint8Array(bytes).buffer;
  const digest = await crypto.subtle.digest('SHA-256', view);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function canvasToPngBase64(canvas: HTMLCanvasElement): Promise<string> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (blob) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }
  }
  const url = canvas.toDataURL('image/png');
  const comma = url.indexOf(',');
  if (comma === -1) throw new Error('Could not encode rendered PDF page as PNG.');
  return url.slice(comma + 1);
}

async function renderPageToPng(page: PdfPageLike): Promise<{ pngBase64: string; width: number; height: number }> {
  if (typeof page.render !== 'function') {
    throw new Error('This PDF page cannot be rendered.');
  }
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = renderScaleForPage(baseViewport.width, baseViewport.height);
  const viewport = page.getViewport({ scale }) as Parameters<PDFPageProxy['render']>[0]['viewport'];
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) {
    freeCanvas(canvas);
    throw new Error('Canvas 2D context is unavailable to render this PDF page.');
  }
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  try {
    const task = page.render({ canvas, viewport });
    await task.promise;
    const pngBase64 = await canvasToPngBase64(canvas);
    return { pngBase64, width, height };
  } finally {
    freeCanvas(canvas);
  }
}

export interface PreparePdfReconstructionOptions {
  scope: EditorScope;
  title: string;
  /** Already-open PDF document in the viewer, when available (avoids re-fetching). */
  existingDoc?: PdfDocumentLike | null;
  /** Relay or direct PDF URL to open when `existingDoc` is absent. */
  pdfUrl?: string | null;
  /** Provenance URL recorded in reconstruction.json. */
  sourceUrl?: string | null;
  license?: string | null;
  /** Optional inclusive 1-based page range; defaults to the full PDF (1..numPages). */
  pageRange?: { start: number; end: number };
  signal?: AbortSignal;
  onProgress?: (progress: PdfReconstructionProgress) => void;
  /** Injectable editor backend for unit testing. */
  backend?: Pick<typeof latexEditor, 'beginPdfReconstruction' | 'addPdfReconstructionPage' | 'finishPdfReconstruction' | 'cancelPdfReconstruction'>;
  /** Injectable renderer for unit testing outside a real canvas. */
  renderPage?: (page: PdfPageLike) => Promise<{ pngBase64: string; width: number; height: number }>;
}

function abortError() {
  const error = new Error('PDF preparation was cancelled.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

/** Loads a PDF of its own. PDF.js closes a document through its loading task, and leaves a supplied worker to us. */
async function openOwnPdf(url: string, signal?: AbortSignal): Promise<{ doc: PdfDocumentLike; close: () => Promise<void> }> {
  const [{ getDocument }, { takePdfWorker }] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.min.mjs'),
    import('../pdf/pdf-worker.ts'),
  ]);
  throwIfAborted(signal);
  const worker = takePdfWorker();
  const loading = getDocument({ url, ...(worker ? { worker } : {}) });
  const close = () => loading.destroy().catch(() => undefined).finally(() => worker?.destroy());
  // A load that is destroyed may never settle, so the abort ends the wait itself.
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return { doc: await Promise.race([loading.promise, aborted]), close };
  } catch (cause) {
    void close();
    throw cause;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Prepares a PDF-backed LaTeX reconstruction project by rendering and uploading each page
 * sequentially in constant memory (O(1) canvas allocation), with no page-count limit and
 * automatic cleanup on cancellation or failure.
 */
export async function preparePdfReconstruction({
  scope,
  title,
  existingDoc,
  pdfUrl,
  sourceUrl,
  license,
  pageRange,
  signal,
  onProgress,
  backend = latexEditor,
  renderPage = renderPageToPng,
}: PreparePdfReconstructionOptions): Promise<EditorReconstruction> {
  throwIfAborted(signal);
  onProgress?.({ phase: 'loading', currentPage: 0, totalPages: 0 });

  let closeOwn: (() => Promise<void>) | null = null;
  let doc: PdfDocumentLike;
  if (existingDoc) {
    doc = existingDoc;
  } else if (pdfUrl) {
    ({ doc, close: closeOwn } = await openOwnPdf(pdfUrl, signal));
  } else {
    throw new Error('No PDF is available to prepare for reconstruction.');
  }

  let sessionId: string | null = null;
  try {
    throwIfAborted(signal);
    const totalPages = doc.numPages;
    if (!Number.isInteger(totalPages) || totalPages < 1) {
      throw new Error('This PDF has no readable pages.');
    }
    const pageStart = pageRange ? Math.max(1, Math.min(totalPages, Math.floor(pageRange.start))) : 1;
    const pageEnd = pageRange ? Math.max(pageStart, Math.min(totalPages, Math.floor(pageRange.end))) : totalPages;

    const rawBytes = await doc.getData();
    const pdfSha256 = await sha256Hex(rawBytes);
    throwIfAborted(signal);

    const beginInput: EditorPdfBeginInput = {
      title,
      totalPages,
      pageStart,
      pageEnd,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(license ? { license } : {}),
      pdfSha256,
    };
    const started = await backend.beginPdfReconstruction(scope, beginInput);
    sessionId = started.sessionId;

    const totalSelected = pageEnd - pageStart + 1;
    for (let pageNumber = pageStart; pageNumber <= pageEnd; pageNumber++) {
      throwIfAborted(signal);
      onProgress?.({ phase: 'rendering', currentPage: pageNumber - pageStart + 1, totalPages: totalSelected });
      const page = await doc.getPage(pageNumber);
      try {
        throwIfAborted(signal);
        const baseViewport = page.getViewport({ scale: 1 });
        const textContent = await page.getTextContent();
        const text = extractPdfPageText(textContent.items, baseViewport.width);
        throwIfAborted(signal);
        const rendered = await renderPage(page);
        throwIfAborted(signal);
        const payload: EditorPdfPageInput = {
          pageNumber,
          text,
          pngBase64: rendered.pngBase64,
          width: rendered.width,
          height: rendered.height,
        };
        await backend.addPdfReconstructionPage(scope, sessionId, payload);
      } finally {
        page.cleanup?.();
      }
    }

    throwIfAborted(signal);
    onProgress?.({ phase: 'finalizing', currentPage: totalSelected, totalPages: totalSelected });
    const result = await backend.finishPdfReconstruction(scope, sessionId);
    sessionId = null;
    return result;
  } catch (cause) {
    if (sessionId) {
      await backend.cancelPdfReconstruction(scope, sessionId).catch(() => undefined);
    }
    throw cause;
  } finally {
    if (closeOwn) {
      await closeOwn();
    }
  }
}
