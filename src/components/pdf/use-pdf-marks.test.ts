import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { act, renderHook } from '@testing-library/react';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { usePdfMarks, type PdfPagesView } from './use-pdf-marks.ts';

const LINES = ['We measure every transformer.', 'The error falls by half.'];
const highlight = (id: string, quote: string): PassageAnnotation => ({ id, sectionId: id, quote, paperId: 'paper', paragraphIndex: 0, kind: 'agent', level: 'full', language: 'en' });

test('a PDF shows its highlights as soon as it is read, loses the last one when it is removed, and is read once', async t => {
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => null);
  let reads = 0;
  const doc = {
    numPages: 1, fingerprints: ['print', null],
    getPage: async () => {
      reads += 1;
      return {
        getViewport: () => ({ width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] }),
        getTextContent: async () => ({ items: LINES.map((str, index) => ({ str, width: 60, hasEOL: true, transform: [10, 0, 0, 10, 0, 90 - 20 * index] })) }),
      };
    },
  } as unknown as PDFDocumentProxy;
  const scroller = document.createElement('div');
  scroller.innerHTML = '<div><div></div></div>';
  document.body.append(scroller);
  const pages: PdfPagesView = { doc, scroller, sheet: scroller.firstElementChild as HTMLElement };
  const props = { root: null, active: null, textPainter: { current: null }, document: null, fill() {} };
  const none: PassageAnnotation[] = [];
  const first: { pages: PdfPagesView | null; passages: PassageAnnotation[] } = { pages, passages: [highlight('a', LINES[1])] };
  const view = renderHook((shown: typeof first) => usePdfMarks({ ...props, ...shown, wanted: shown.passages.length > 0 }), { initialProps: first });
  t.after(() => { view.unmount(); scroller.remove(); });
  const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 10); }); });
  const bands = () => scroller.querySelectorAll('.vn-band:not([data-leaving])').length;
  await settle();
  assert.equal(bands(), 1);
  assert.equal(await view.result.current?.marked('a'), true);
  view.rerender({ pages, passages: none });
  await settle();
  assert.equal(bands(), 0);
  view.rerender({ pages: null, passages: none });
  view.rerender({ pages, passages: [highlight('b', LINES[0])] });
  await settle();
  assert.equal(bands(), 1);
  assert.equal(reads, 1);
});
