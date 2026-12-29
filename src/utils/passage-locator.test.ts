import test from 'node:test';
import assert from 'node:assert/strict';
import type { Block, Inline } from './full-text.ts';
import { documentLetters } from './passage-locator.ts';

// Documents written in the shapes full-text.ts produces. Synthetic, not captured.
/** The formula mark of src/components/pdf/agent-passage.ts, written out so the tests state it. */
const F = '';

const text = (value: string): Inline => ({ t: 'text', text: value });
const p = (...children: (Inline | string)[]): Block => ({ t: 'p', children: children.map(child => (typeof child === 'string' ? text(child) : child)) });
const math: Inline = { t: 'math', mathml: '<math><mi>E</mi></math>', tex: 'E' };
const equation: Block = { t: 'equation', tex: 'E = mc^2' };

test('the letters of every inline and block type, formulas side by side one mark', () => {
  const blocks: Block[] = [
    { t: 'heading', level: 2, label: '2', children: [text('Results')] },
    p(
      'See ',
      { t: 'ref', target: 'bib3', cites: true, children: [text('[3]')] },
      ' and ',
      { t: 'strong', children: [text('bold')] },
      { t: 'link', href: 'https://example.org', children: [text('here')] },
      { t: 'highlight', token: 'h1', color: 'yellow', children: [text('marked')] },
      { t: 'language', lang: 'fr', children: [text('mot')] },
      { t: 'sup', children: [{ t: 'ref', target: 'fn1', children: [text('1')] }] },
      { t: 'break' },
      { t: 'code', children: [text('fn')] },
      { t: 'sub', children: [text('i')] },
      { t: 'em', children: [text('x')] },
      math,
      { t: 'formula-image', src: 'formula.png' },
      ' end',
    ),
    equation,
    { t: 'list', ordered: false, items: [[text('one')], [text('two')]] },
    { t: 'list', ordered: true, items: [[text('ignored')]], itemBlocks: [[p('first'), equation]] },
    { t: 'figure', images: [{ src: 'figure.png' }], caption: [text('Caption words')] },
    { t: 'table', caption: [text('Table words')], rows: [[{ header: true, colSpan: 1, rowSpan: 1, content: [text('cell')] }]] },
  ];
  assert.equal(documentLetters(blocks), `resultsseeandboldheremarkedmotfnix${F}end${F}onetwofirst${F}`);
});

test('formula marks side by side fuse, across blocks and past a figure', () => {
  const figure: Block = { t: 'figure', images: [], caption: [] };
  assert.equal(documentLetters([p('ab', math), equation, figure, p(math, 'cd')]), `ab${F}cd`);
  assert.equal(documentLetters([p('a', math, math, 'b')]), `a${F}b`);
});
