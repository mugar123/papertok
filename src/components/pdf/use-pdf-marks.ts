import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { highlightColor } from '../../services/user-highlight-service.ts';
import { lettersIn, lettersOf, projectArticle, type ArticleProjection } from './agent-passage.ts';
import { annotationRange } from './passage-range.ts';
import type { bandPainter } from './passage-bands.ts';
import { pdfMarkPainter, type PdfMark } from './pdf-marks.ts';
import { BESIDE_LETTERS, readPdfWords, type PdfLines, type PdfWords } from './pdf-words.ts';

/** The pages of an open PDF (pdf-pages.tsx): its document, what scrolls and the pages' parent. */
export type PdfPagesView = { doc: PDFDocumentProxy; scroller: HTMLElement; sheet: HTMLElement };

/** The PDF on screen, as the reader's agent marks it (use-agent-annotations.ts). */
export interface PdfMarksView {
  scroller: HTMLElement;
  painter: RefObject<ReturnType<typeof pdfMarkPainter> | null>;
  /** Whether a highlight just saved is on its page; null while the PDF is still being read. */
  marked: (id: string) => Promise<boolean | null>;
  near: (id: string) => string[];
  placeAt: (id: string, lines: PdfLines) => Promise<boolean>;
  /** Brings a highlight's page into view; false when it is on none. */
  goTo: (id: string) => boolean;
}

/** How long a highlight waits to be looked for: the PDF's text is read, and the render that has it done. */
const LOOK_MS = 50;
const LOOKS = 80;
/** Where the first line of a highlight gone to comes to rest, as a share of the view. */
const LAND = 0.3;

/** The words of the PDFs read, so going back to one does not read it again. */
const wordsOf = new WeakMap<PDFDocumentProxy, PdfWords>();

/**
 * The paper's highlights on the PDF on screen. The text the Reader keeps under the PDF says which
 * words each one covers and what stands beside them; without that text, the words it was saved with.
 */
export function usePdfMarks({ pages, wanted, root, passages, active, textPainter, document: shownDocument, fill }: {
  pages: PdfPagesView | null;
  /** The PDF is on screen and has something to mark, or an agent that could mark it. */
  wanted: boolean;
  root: HTMLElement | null;
  passages: PassageAnnotation[];
  active: string | null;
  textPainter: RefObject<ReturnType<typeof bandPainter> | null>;
  /** The text in `root`: another one is read again. */
  document: unknown;
  /** Mounts the rest of a text still mounting in parts. */
  fill: () => void;
}): PdfMarksView | null {
  const [, setRead] = useState<PDFDocumentProxy | null>(null);
  const doc = pages?.doc ?? null;
  const words = (doc && wordsOf.get(doc)) ?? null;
  const needed = wanted && doc !== null && !words;
  useEffect(() => {
    if (!needed || !doc) return undefined;
    const reading = new AbortController();
    readPdfWords(doc, reading.signal).then((found) => {
      wordsOf.set(doc, found);
      if (!reading.signal.aborted) setRead(doc);
    }, (error: unknown) => {
      // Without its text a PDF shows as it is. The highlights stay in Text and in Notes.
      if (!reading.signal.aborted) console.warn('The PDF’s text could not be read', error);
    });
    return () => reading.abort();
  }, [needed, doc]);

  const painter = useRef<ReturnType<typeof pdfMarkPainter> | null>(null);
  const named = useRef(new Map<string, Map<string, PdfLines>>());
  useEffect(() => {
    if (!pages || !words) return undefined;
    // A version's PDF is another document with the same words: its lines are its own.
    const print = String(pages.doc.fingerprints[0]);
    const lines = named.current.get(print) ?? new Map<string, PdfLines>();
    named.current.set(print, lines);
    const created = pdfMarkPainter(pages.sheet, words, lines);
    painter.current = created;
    return () => {
      created.dispose();
      painter.current = null;
    };
  }, [pages, words]);

  const projected = useRef<{ root: HTMLElement; document: unknown; version: number; value: ArticleProjection } | null>(null);
  useEffect(() => {
    if (!words) return undefined;
    let current = true;
    // `fill` mounts the text at once, which React does not do from inside an effect.
    queueMicrotask(() => {
      if (!current) return;
      if (root && passages.length) fill();
      const version = textPainter.current?.textVersion() ?? -1;
      const article = () => {
        const last = projected.current;
        if (root && !(last?.root === root && last.document === shownDocument && last.version === version)) {
          projected.current = { root, document: shownDocument, version, value: projectArticle(root) };
        }
        return projected.current!.value;
      };
      painter.current?.show(passages.map((passage): PdfMark => {
        const range = root && annotationRange(root, passage);
        return {
          id: passage.id, color: highlightColor(passage),
          words: range ? lettersIn(article(), range, BESIDE_LETTERS) : { needle: lettersOf(passage.quote) + lettersOf(passage.endQuote ?? ''), before: '', after: '' },
        };
      }));
    });
    return () => { current = false; };
  }, [words, root, passages, textPainter, shownDocument, fill, pages]);
  useEffect(() => { painter.current?.emphasize(active); }, [active, words, pages]);

  const scroller = pages?.scroller ?? null;
  return useMemo(() => {
    if (!scroller) return null;
    const looked = async (id: string) => {
      for (let look = 0; look < LOOKS; look += 1) {
        const marked = painter.current?.marked(id) ?? null;
        if (marked !== null) return marked;
        await new Promise(resolve => { setTimeout(resolve, LOOK_MS); });
      }
      return null;
    };
    return {
      scroller, painter,
      marked: looked,
      near: id => painter.current?.near(id) ?? [],
      async placeAt(id, lines) {
        await looked(id);
        return painter.current?.placeAt(id, lines) ?? false;
      },
      goTo(id) {
        const [first] = painter.current?.boxesOf(id) ?? [];
        if (!first) return false;
        const by = first.block.getBoundingClientRect().top + first.box.top - scroller.getBoundingClientRect().top;
        if (by < 0 || by + first.box.bottom - first.box.top > scroller.clientHeight) {
          const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          scroller.scrollBy({ top: by - scroller.clientHeight * LAND, behavior: reduced ? 'instant' : 'smooth' });
        }
        return true;
      },
    };
  }, [scroller]);
}
