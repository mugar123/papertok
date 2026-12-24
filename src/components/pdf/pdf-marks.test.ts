import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { pdfMarkPainter, type PdfMark } from './pdf-marks.ts';
import type { PdfLines, PdfWords } from './pdf-words.ts';

const PRINTED = ['theerrorfallsbyhalf', 'anunrelatedline', 'theerrorfallsbyhalf'];

/** One line to a page, set across the middle of it. */
function printed(): PdfWords {
  const words: PdfWords = { key: PRINTED.join(''), runs: [], runOf: [], from: [], to: [], lines: [] };
  PRINTED.forEach((text, index) => {
    const start = words.runOf.length;
    words.runs.push({ page: index + 1, text, left: 0.1, top: 0.5, width: 0.8, height: 0.02 });
    for (let at = 0; at < text.length; at += 1) {
      words.runOf.push(index);
      words.from.push(at);
      words.to.push(at + 1);
    }
    words.lines.push({ page: index + 1, text, start, end: words.runOf.length });
  });
  return words;
}

function open(t: TestContext, lines = new Map<string, PdfLines>()) {
  const sheet = document.createElement('div');
  sheet.innerHTML = '<div></div><div></div><div></div>';
  document.body.append(sheet);
  const painter = pdfMarkPainter(sheet, printed(), lines, text => text.length);
  t.after(() => { painter.dispose(); sheet.remove(); });
  const bands = () => [...sheet.querySelectorAll<HTMLElement>('.vn-band')];
  return { sheet, painter, bands, pages: () => bands().map(band => [...sheet.children].indexOf(band.closest('.pdf-marks')!.parentElement!) + 1) };
}
const mark = (id: string, needle: string, color = 'yellow', before = ''): PdfMark => ({ id, color, words: { needle, before, after: '' } });

test('a highlight is painted on its page in its colour, and changing the colour paints no second one', t => {
  const { painter, bands, pages } = open(t);
  painter.show([mark('a', 'unrelatedline')]);
  const [band] = bands();
  assert.deepEqual(pages(), [2]);
  assert.equal(band.dataset.color, 'yellow');
  assert.ok(Number.parseFloat(band.style.left) > 10);
  painter.show([mark('a', 'unrelatedline', 'teal')]);
  assert.deepEqual(bands(), [band]);
  assert.equal(band.dataset.color, 'teal');
});

test('a highlight taken away fades and goes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { painter, bands } = open(t);
  painter.show([mark('a', 'unrelatedline')]);
  painter.show([]);
  assert.equal(bands()[0].hasAttribute('data-leaving'), true);
  t.mock.timers.tick(1000);
  assert.equal(bands().length, 0);
  assert.equal(painter.marked('a'), null);
});

test('words in two places wait for the lines the agent names, and keep them through a repaint', t => {
  const lines = new Map<string, PdfLines>();
  const { painter, bands, pages } = open(t, lines);
  const twice = mark('a', 'theerrorfallsbyhalf');
  painter.show([twice]);
  assert.equal(painter.marked('a'), false);
  assert.equal(bands().length, 0);
  assert.equal(painter.placeAt('a', { first: 2, last: 2 }), false);
  assert.equal(painter.placeAt('a', { first: 3, last: 3 }), true);
  assert.deepEqual(pages(), [3]);
  painter.show([{ ...twice, words: { ...twice.words, after: 'more' } }]);
  assert.deepEqual(pages(), [3]);
  // Leaving the PDF for the text and coming back paints it there again.
  painter.dispose();
  const again = open(t, lines);
  again.painter.show([twice]);
  assert.deepEqual(again.pages(), [3]);
});

test('a mark held for its arrival is hidden from its first frame until it is released', t => {
  const { painter, bands } = open(t);
  painter.hold('a');
  painter.show([mark('a', 'unrelatedline')]);
  assert.equal(bands()[0].hasAttribute('data-arriving'), true);
  painter.release('a');
  painter.emphasize('a');
  assert.equal(bands()[0].hasAttribute('data-arriving'), false);
  assert.equal(bands()[0].hasAttribute('data-active'), true);
});
