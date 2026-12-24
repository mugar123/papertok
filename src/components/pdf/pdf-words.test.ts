import assert from 'node:assert/strict';
import test from 'node:test';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { FORMULA, marksOf } from './agent-passage.ts';
import { linesNear, locatePdfWords, pdfBoxes, readPdfWords, type PdfSpan, type PdfWords } from './pdf-words.ts';

type Item = { str: string; x?: number; y?: number; width?: number; size?: number; upright?: boolean; hasEOL?: boolean };

/** A PDF of 100 by 100 pages, each letter 1 wide, as PDF.js hands its text over. */
const pdf = (pages: Item[][]) => ({
  numPages: pages.length,
  getPage: async (number: number) => ({
    getViewport: () => ({ width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] }),
    getTextContent: async () => ({
      items: pages[number - 1].map(({ str, x = 0, y = 90, width = str.length, size = 10, upright = false, hasEOL = false }) => ({
        str, width, hasEOL, transform: upright ? [0, size, -size, 0, x, y] : [size, 0, 0, size, x, y],
      })),
    }),
  }),
}) as unknown as Pick<PDFDocumentProxy, 'numPages' | 'getPage'>;

const lines = (...texts: string[]) => texts.map((str, index) => ({ str, y: 90 - index * 10, hasEOL: true }));
const letters = (text: string) => marksOf(text).map(({ mark }) => mark).join('');
const sought = (needle: string, before = '', after = '') => ({ needle: letters(needle), before: letters(before), after: letters(after) });
const printed = ({ key }: PdfWords, spans: PdfSpan[] | null) => spans?.map(({ start, end }) => key.slice(start, end)) ?? null;

test('words broken over lines and set with a ligature are one place', async () => {
  const words = await readPdfWords(pdf([lines('We measure the ef-', 'ﬁciency of every trans-', 'former we trained.')]));
  const spans = locatePdfWords(words, sought('the efficiency of every transformer'));
  assert.deepEqual(printed(words, spans), ['theefficiencyofeverytransformer']);
});

test('a passage goes on past the head of the next page, which is not marked', async () => {
  const words = await readPdfWords(pdf([
    lines('Training on longer sequences was'),
    lines('Preprint under review, 14 March', 'the main reason accuracy improved.'),
  ]));
  const spans = locatePdfWords(words, sought('longer sequences was the main reason accuracy', 'Training on', 'improved.'));
  assert.deepEqual(printed(words, spans), ['longersequenceswas', 'themainreasonaccuracy']);
});

test('what a formula prints is marked with the words around it', async () => {
  const words = await readPdfWords(pdf([lines('the bound holds when x1 + y2 ≤ 3 for every graph of the family')]));
  const spans = locatePdfWords(words, { needle: `${letters('the bound holds when')}${FORMULA}${letters('for every graph')}`, before: '', after: '' });
  assert.deepEqual(printed(words, spans), ['theboundholdswhenx1y23foreverygraph']);
});

test('of two places with the same words, the one beside the same text is marked, and neither when nothing tells them apart', async () => {
  const words = await readPdfWords(pdf([lines('On images the error falls by half.', 'Something else entirely.', 'On speech the error falls by half.')]));
  const spans = locatePdfWords(words, sought('the error falls by half', 'Something else entirely. On speech'));
  assert.equal(spans?.length, 1);
  assert.ok(spans[0].start > words.lines[1].end);
  assert.equal(locatePdfWords(words, sought('the error falls by half')), null);
});

test('words the PDF does not print have no place', async () => {
  const words = await readPdfWords(pdf([lines('We measure the efficiency of every transformer.')]));
  assert.equal(locatePdfWords(words, sought('a sentence only the web version of this paper has')), null);
  // Common words of it that stand pages apart are not the passage.
  const long = await readPdfWords(pdf([lines('Training on speech is slow.'), lines('Nothing here matters to it.'), lines('The model is small.')]));
  assert.equal(locatePdfWords(long, sought('training on so the model is', 'the web version says that', 'and more was said')), null);
});

test('a passage that is all formula has no place until the agent names its lines', async () => {
  const words = await readPdfWords(pdf([lines('we have', 'x1 + y2 = 3', 'as before')]));
  const formula = { needle: FORMULA, before: letters('we have'), after: letters('as before') };
  assert.equal(locatePdfWords(words, formula), null);
  assert.equal(printed(words, locatePdfWords(words, formula, { first: 2, last: 2 }))?.[0], 'x1y23');
  assert.equal(locatePdfWords(words, formula, { first: 1, last: 400 }), null);
});

test('the lines the agent names settle words that are in two places, and count only when they hold some of them', async () => {
  const words = await readPdfWords(pdf([lines('the error falls by half', 'an unrelated line', 'the error falls by half')]));
  const spans = locatePdfWords(words, sought('the error falls by half'), { first: 3, last: 3 });
  assert.deepEqual(spans, [{ start: words.lines[2].start, end: words.lines[2].end }]);
  assert.equal(locatePdfWords(words, sought('the error falls by half'), { first: 2, last: 2 }), null);
  assert.equal(locatePdfWords(words, sought('the error falls by half'), { first: 40, last: 41 }), null);
});

test('the agent is shown numbered lines near words that have no clear place', async () => {
  const text = Array.from({ length: 60 }, (_, index) => `line ${'abcdefghij'[index % 10].repeat(8)}${'klmnopqrst'[Math.floor(index / 10)].repeat(8)} of the paper`);
  const words = await readPdfWords(pdf([lines(...text)]));
  const near = linesNear(words, { needle: letters('nothing printed here'), before: letters(text[29]), after: '' });
  assert.ok(near.includes(`31\t${text[30]}`));
  assert.ok(near.length < 40);
  assert.deepEqual(linesNear(words, sought('nothing printed here')), []);
});

test('boxes cover the words of each printed line, apart in two columns, and leave sideways text out', async () => {
  const words = await readPdfWords(pdf([[
    { str: 'arXiv 2612.00001', upright: true, x: 2, y: 40, hasEOL: true },
    { str: 'the first', x: 10, y: 50 }, { str: 'words', x: 20, y: 50, hasEOL: true },
    { str: 'the second words', x: 55, y: 50, hasEOL: true },
  ]]));
  assert.equal(words.key, letters('the first words the second words'));
  const spans = locatePdfWords(words, sought('first words the second'));
  const boxes = pdfBoxes(words, spans!, text => text.length).map(({ page, left, right }) => ({ page, left: Math.round(left * 100), right: Math.round(right * 100) }));
  assert.deepEqual(boxes, [{ page: 1, left: 14, right: 25 }, { page: 1, left: 55, right: 65 }]);
});
