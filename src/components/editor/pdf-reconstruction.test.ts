import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorPdfBeginInput, EditorPdfPageInput, EditorReconstruction } from '../../models/latex-editor.ts';
import { extractPdfPageText, preparePdfReconstruction, renderScaleForPage, type PdfDocumentLike, type PdfReconstructionProgress } from './pdf-reconstruction.ts';

function span(str: string, x: number, y: number, width = str.length * 5, height = 10) {
  return { str, transform: [height, 0, 0, height, x, y], width, height };
}

test('extractPdfPageText preserves single-column reading order', () => {
  const items = [
    span('First line of paragraph.', 50, 700, 120),
    span('Second', 50, 680, 35),
    span('line continues.', 92, 680, 70),
    span('Third line.', 50, 660, 55),
  ];
  assert.equal(
    extractPdfPageText(items, 600),
    'First line of paragraph.\nSecond line continues.\nThird line.',
  );
});

test('extractPdfPageText separates two-column papers across tight 12–24 pt gutters while keeping full-width titles above', () => {
  for (const gutter of [12, 18, 22.5, 24, 110]) {
    const pageWidth = 612;
    const leftRight = pageWidth / 2 - gutter / 2;
    const rightLeft = pageWidth / 2 + gutter / 2;
    const colWidth = leftRight - 54;
    const items = [
      span('A Full-Width Scientific Paper Title Across Columns', 80, 750, 452, 14),
      span('Left 0', 54, 700, colWidth, 10),
      span('Right 0', rightLeft, 700, colWidth, 10),
      span('Left 1', 54, 684, colWidth, 10),
      span('Right 1', rightLeft, 684, colWidth, 10),
      span('Left 2', 54, 668, colWidth, 10),
      span('Right 2', rightLeft, 668, colWidth, 10),
      span('Left 3', 54, 652, colWidth, 10),
      span('Right 3', rightLeft, 652, colWidth, 10),
    ];
    assert.equal(
      extractPdfPageText(items, pageWidth),
      [
        'A Full-Width Scientific Paper Title Across Columns',
        'Left 0',
        'Left 1',
        'Left 2',
        'Left 3',
        'Right 0',
        'Right 1',
        'Right 2',
        'Right 3',
      ].join('\n'),
      `gutter=${gutter}pt`,
    );
  }
});

test('extractPdfPageText separates two-column pages with misaligned baselines, large spanning headers, ragged left columns, and overhanging words', () => {
  const pageWidth = 612;
  // 1) Misaligned baselines (6 pt offset between left and right columns — 0 shared baseline pairs)
  const misaligned = [
    span('Left 0', 54, 700, 240, 10),
    span('Right 0', 318, 694, 240, 10),
    span('Left 1', 54, 684, 240, 10),
    span('Right 1', 318, 678, 240, 10),
    span('Left 2', 54, 668, 240, 10),
    span('Right 2', 318, 662, 240, 10),
    span('Left 3', 54, 652, 240, 10),
    span('Right 3', 318, 646, 240, 10),
  ];
  assert.equal(
    extractPdfPageText(misaligned, pageWidth),
    ['Left 0', 'Left 1', 'Left 2', 'Left 3', 'Right 0', 'Right 1', 'Right 2', 'Right 3'].join('\n'),
  );

  // 2) Large full-width header/abstract (>60% of rows) above two-column body
  const bigHeader = [
    ...Array.from({ length: 10 }, (_, i) => span(`Full width header line ${i}`, 54, 760 - i * 14, 504, 10)),
    ...Array.from({ length: 4 }, (_, i) => span(`Body left ${i}`, 54, 600 - i * 14, 240, 10)),
    ...Array.from({ length: 4 }, (_, i) => span(`Body right ${i}`, 318, 600 - i * 14, 240, 10)),
  ];
  assert.equal(
    extractPdfPageText(bigHeader, pageWidth),
    [
      ...Array.from({ length: 10 }, (_, i) => `Full width header line ${i}`),
      'Body left 0', 'Body left 1', 'Body left 2', 'Body left 3',
      'Body right 0', 'Body right 1', 'Body right 2', 'Body right 3',
    ].join('\n'),
  );

  // 3) Ragged-right left column with short lines + slightly overhanging left word
  const ragged = [
    span('Ref [112] short', 54, 700, 160, 10),
    span('Ref [116] full width line', 315, 700, 240, 10),
    span('Ref [113] full line reaching gutter edge', 54, 684, 243, 10),
    span('Ref [117] full width line', 315, 684, 240, 10),
    span('Ref [114] short', 54, 668, 175, 10),
    span('Ref [118] full width line', 315, 668, 240, 10),
    span('Ref [115] slight-overhang-url', 54, 652, 256, 10),
    span('Ref [119] full width line', 315, 652, 240, 10),
    span('Ref [120] another left line', 54, 636, 240, 10),
    span('Ref [121] another right line', 315, 636, 240, 10),
  ];
  assert.equal(
    extractPdfPageText(ragged, pageWidth),
    [
      'Ref [112] short',
      'Ref [113] full line reaching gutter edge',
      'Ref [114] short',
      'Ref [115] slight-overhang-url',
      'Ref [120] another left line',
      'Ref [116] full width line',
      'Ref [117] full width line',
      'Ref [118] full width line',
      'Ref [119] full width line',
      'Ref [121] another right line',
    ].join('\n'),
  );

  // 4) Mid-page full-width spanning figure caption flushes upper columns before continuing lower columns
  const midSpan = [
    span('Top left 0', 54, 720, 240, 10),
    span('Top right 0', 318, 720, 240, 10),
    span('Top left 1', 54, 704, 240, 10),
    span('Top right 1', 318, 704, 240, 10),
    span('Figure 1: A full-width spanning caption across both columns in the middle of the page.', 54, 660, 504, 10),
    span('Bottom left 0', 54, 620, 240, 10),
    span('Bottom right 0', 318, 620, 240, 10),
    span('Bottom left 1', 54, 604, 240, 10),
    span('Bottom right 1', 318, 604, 240, 10),
  ];
  assert.equal(
    extractPdfPageText(midSpan, pageWidth),
    [
      'Top left 0', 'Top left 1', 'Top right 0', 'Top right 1',
      'Figure 1: A full-width spanning caption across both columns in the middle of the page.',
      'Bottom left 0', 'Bottom left 1', 'Bottom right 0', 'Bottom right 1',
    ].join('\n'),
  );
});

test('extractPdfPageText does not transpose a small two-column table inside a single-column prose page', () => {
  const pageWidth = 612;
  const prose = Array.from({ length: 20 }, (_, i) =>
    span(`Full-width single-column prose paragraph line number ${i} extending across the entire width.`, 54, 760 - i * 14, 504, 10),
  );
  const table = Array.from({ length: 4 }, (_, i) => [
    span(`Wide metric description row ${i}`, 54, 440 - i * 14, 210, 10),
    span(`Measured experimental value ${i}`, 330, 440 - i * 14, 210, 10),
  ]).flat();
  const lines = extractPdfPageText([...prose, ...table], pageWidth).split('\n');
  assert.equal(lines.at(-4), 'Wide metric description row 0 Measured experimental value 0');
  assert.equal(lines.at(-1), 'Wide metric description row 3 Measured experimental value 3');
});

test('extractPdfPageText isolates rotated arXiv margin stamps and handles asymmetric gutters with tight 6.5 pt gaps', () => {
  const pageWidth = 612;
  // Asymmetric page margins shift the column gutter left of page center (260..280, center 270).
  // One row has a tight 6.5 pt gap right inside the gutter, plus a vertical 90° arXiv stamp.
  const items = [
    { str: 'arXiv:1810.04805v2 [cs.CL] 24 May 2019', transform: [0, 12, -12, 0, 18, 300], width: 340, height: 12 },
    span('Left asymmetric 0', 30, 700, 230, 10),
    span('Right asymmetric 0', 280, 700, 280, 10),
    span('Left asymmetric 1', 30, 684, 230, 10),
    span('Right asymmetric 1', 280, 684, 280, 10),
    span('Left tight gap', 30, 668, 237, 10),
    span('Right tight gap', 273.5, 668, 280, 10),
    span('Left asymmetric 3', 30, 652, 230, 10),
    span('Right asymmetric 3', 280, 652, 280, 10),
    span('Left asymmetric 4', 30, 636, 230, 10),
    span('Right asymmetric 4', 280, 636, 280, 10),
  ];
  assert.equal(
    extractPdfPageText(items, pageWidth),
    [
      'Left asymmetric 0',
      'Left asymmetric 1',
      'Left tight gap',
      'Left asymmetric 3',
      'Left asymmetric 4',
      'Right asymmetric 0',
      'Right asymmetric 1',
      'Right tight gap',
      'Right asymmetric 3',
      'Right asymmetric 4',
      'arXiv:1810.04805v2 [cs.CL] 24 May 2019',
    ].join('\n'),
  );
});

test('extractPdfPageText keeps single-column prose intact when normal word spaces cross the page center', () => {
  const items = [
    span('The quick brown fox jumps over', 54, 700, 248, 10),
    span('the lazy dog in the laboratory.', 305.5, 700, 250, 10),
    span('Another full line of ordinary text', 54, 684, 249, 10),
    span('continuing smoothly past center.', 306, 684, 250, 10),
    span('A third line of scientific prose', 54, 668, 248, 10),
    span('measured across the same column.', 305, 668, 250, 10),
    span('A fourth line confirming single', 54, 652, 248, 10),
    span('column reading order holds here.', 305.5, 652, 250, 10),
  ];
  assert.equal(extractPdfPageText(items, 612), [
    'The quick brown fox jumps over the lazy dog in the laboratory.',
    'Another full line of ordinary text continuing smoothly past center.',
    'A third line of scientific prose measured across the same column.',
    'A fourth line confirming single column reading order holds here.',
  ].join('\n'));
});

test('renderScaleForPage keeps standard pages crisp and bounds oversized pages to 2048 px', () => {
  assert.equal(renderScaleForPage(612, 792), 2048 / 792);
  assert.equal(renderScaleForPage(400, 500), 2.75);
});

function fakePdf(pageTexts: string[]): PdfDocumentLike {
  return {
    numPages: pageTexts.length,
    getData: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
    getPage: async (pageNumber: number) => ({
      getViewport: () => ({ width: 600, height: 800 }),
      getTextContent: async () => ({
        items: [span(pageTexts[pageNumber - 1] ?? '', 50, 700, 200)],
      }),
      cleanup() {},
    }),
  };
}

test('preparePdfReconstruction streams every page sequentially with no page cap and reports progress', async () => {
  const begun: EditorPdfBeginInput[] = [];
  const uploaded: EditorPdfPageInput[] = [];
  const progress: PdfReconstructionProgress[] = [];
  const cancelled: string[] = [];
  const prepared: EditorReconstruction = {
    project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction', reconstructionKind: 'pdf' },
    figures: [],
    notice: 'Reconstructed from PDF.',
    pdf: { totalPages: 55, pageStart: 1, pageEnd: 55, scannedLikely: false },
  };
  const pages = Array.from({ length: 55 }, (_, i) => `Content on page ${i + 1} with value 0.${i + 10}`);
  const result = await preparePdfReconstruction({
    scope: { uid: 'u1', paperKey: 'doi:10.1000/test' },
    title: 'Long Monograph',
    existingDoc: fakePdf(pages),
    sourceUrl: 'https://publisher.example.org/paper.pdf',
    license: 'CC-BY-4.0',
    onProgress: p => progress.push(p),
    renderPage: async () => ({ pngBase64: 'iVBORw0KGgo=', width: 1200, height: 1600 }),
    backend: {
      beginPdfReconstruction: async (_scope, input) => {
        begun.push(input);
        return { sessionId: 'a'.repeat(64) };
      },
      addPdfReconstructionPage: async (_scope, _sessionId, page) => {
        uploaded.push(page);
      },
      finishPdfReconstruction: async () => prepared,
      cancelPdfReconstruction: async (_scope, sessionId) => {
        cancelled.push(sessionId);
      },
    },
  });

  assert.equal(result, prepared);
  assert.equal(begun.length, 1);
  assert.equal(begun[0].totalPages, 55);
  assert.equal(begun[0].pageStart, 1);
  assert.equal(begun[0].pageEnd, 55);
  assert.equal(begun[0].pdfSha256.length, 64);
  assert.equal(uploaded.length, 55);
  assert.equal(uploaded[0].pageNumber, 1);
  assert.equal(uploaded[54].pageNumber, 55);
  assert.match(uploaded[54].text, /Content on page 55/);
  assert.equal(cancelled.length, 0);
  assert.equal(progress[0].phase, 'loading');
  assert.equal(progress.at(-1)?.phase, 'finalizing');
});

test('preparePdfReconstruction cancels and cleans up its Rust session when aborted mid-upload', async () => {
  const controller = new AbortController();
  const cancelled: string[] = [];
  let uploadedCount = 0;

  await assert.rejects(
    preparePdfReconstruction({
      scope: { uid: 'u1', paperKey: 'doi:10.1000/abort' },
      title: 'Aborted PDF',
      existingDoc: fakePdf(['Page 1', 'Page 2', 'Page 3']),
      signal: controller.signal,
      renderPage: async () => ({ pngBase64: 'iVBORw0KGgo=', width: 800, height: 1000 }),
      backend: {
        beginPdfReconstruction: async () => ({ sessionId: 'b'.repeat(64) }),
        addPdfReconstructionPage: async () => {
          uploadedCount++;
          if (uploadedCount === 1) controller.abort();
        },
        finishPdfReconstruction: async () => {
          throw new Error('should not finish');
        },
        cancelPdfReconstruction: async (_scope, sessionId) => {
          cancelled.push(sessionId);
        },
      },
    }),
    (error: Error) => error.name === 'AbortError',
  );
  assert.equal(uploadedCount, 1);
  assert.deepEqual(cancelled, ['b'.repeat(64)]);
});

test('preparePdfReconstruction fails honestly when PDF bytes or page text cannot be read', async () => {
  let begun = 0;
  await assert.rejects(
    preparePdfReconstruction({
      scope: { uid: 'u1', paperKey: 'doi:10.1000/bad-bytes' },
      title: 'Broken PDF',
      existingDoc: {
        numPages: 1,
        getData: async () => { throw new Error('corrupt PDF stream'); },
        getPage: async () => { throw new Error('should not read page'); },
      },
      renderPage: async () => ({ pngBase64: 'iVBORw0KGgo=', width: 800, height: 1000 }),
      backend: {
        beginPdfReconstruction: async () => { begun++; return { sessionId: 'c'.repeat(64) }; },
        addPdfReconstructionPage: async () => {},
        finishPdfReconstruction: async () => { throw new Error('should not finish'); },
        cancelPdfReconstruction: async () => {},
      },
    }),
    /corrupt PDF stream/,
  );
  assert.equal(begun, 0);

  const cancelled: string[] = [];
  await assert.rejects(
    preparePdfReconstruction({
      scope: { uid: 'u1', paperKey: 'doi:10.1000/bad-text' },
      title: 'Broken Text Stream',
      existingDoc: {
        numPages: 1,
        getData: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        getPage: async () => ({
          getViewport: () => ({ width: 600, height: 800 }),
          getTextContent: async () => { throw new Error('text stream damaged'); },
        }),
      },
      renderPage: async () => ({ pngBase64: 'iVBORw0KGgo=', width: 800, height: 1000 }),
      backend: {
        beginPdfReconstruction: async () => ({ sessionId: 'd'.repeat(64) }),
        addPdfReconstructionPage: async () => {},
        finishPdfReconstruction: async () => { throw new Error('should not finish'); },
        cancelPdfReconstruction: async (_scope, sessionId) => { cancelled.push(sessionId); },
      },
    }),
    /text stream damaged/,
  );
  assert.deepEqual(cancelled, ['d'.repeat(64)]);
});
